/**
 * 66 号 T11：真实受邀人类 NPC 的小屋用餐路线（纯路线支持，不新建系统、不改日程）。
 * 覆盖：
 * - 小屋访客锚点 home_entry_meal / home_table_meal 与餐椅座位从 homeLayout / 实体注册表 / mapRegistry 派生（不手写坐标）；
 * - NPC 门户 home_meal_in / home_meal_out 与小镇 door_home 成对，town ↔ home 以及超市 / 银行 / 美容院经小镇到 home 的门户序列；
 * - 小屋实体细格上的真实寻路：玄关 ↔ 餐桌 / 椅前站位，逐段不穿实体、落在可走格上；
 * - WorldNpcService 以 mealVisit 同一份请求走向左右椅各自的站位，再离席经原门户回小镇；
 *   全程无同图瞬移、无复制居民、不改班表；租约丢失（endLease）后仍能从座位起身回到日程。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeSvgEl, makeWorldSvg } from '../../fakeSvg';
import { loadContent } from '../../helpers';
import { HOME_MAP_ID, homeAnchorOf, homeBuiltInRegistry } from '../../../src/core/scene/home/homeEntities';
import { NPC_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { isSegmentClear } from '../../../src/core/scene/navigation/collision';
import { findPairedPortal, fromRegistry, registryAnchorPoint } from '../../../src/core/scene/mapRegistry';
import {
  clearNpcCollision,
  graphOf,
  npcGridOf,
  planAnchorWalk,
  portalRoute,
  registerNpcCollision,
  resetRouteCaches,
  type NpcPlacement,
  worldRoutePlanner,
} from '../../../src/core/scene/actor/npcRuntime';
import { anchorIdsOf, anchorPoint, HOME_DINING_SEATS, NPC_PORTALS } from '../../../src/core/scene/navigation/worldAnchors';
import { diningStop } from '../../../src/activities/home/mealVisit';
import { isPixelPassable } from '../../../src/core/home/roomNav';
import { WorldNpcService, registerLeaseOwner, resetLeaseOwners, worldNpcs } from '../../../src/ui/scene/actor/worldNpcs';
import { SceneNpcLayer } from '../../../src/ui/scene/actor/npcProjection';
import { SceneRenderer } from '../../../src/ui/scene/rendering/sceneRenderer';
import { HOME_INDOOR_PROFILE } from '../../../src/core/scene/actor/indoorActorProfile';

/** 小镇当地 2026-12-09（周三）某一分钟的 UTC 毫秒（doc59Participant 同一套） */
const at = (minute: number): number => Date.UTC(2026, 11, 9, 0, 0, 0) + (minute - 8 * 60) * 60_000;

const OWNER = 'home-meal';
const right = HOME_DINING_SEATS.find(c => c.instanceId === 'home_chair_r')!;
const HOME_ANCHOR_IDS = ['home_entry_meal', 'home_table_meal', ...HOME_DINING_SEATS.flatMap(c => [c.approachId, c.seatId])];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetLeaseOwners();
  clearNpcCollision(HOME_MAP_ID);
  resetRouteCaches();
});

describe('66 T11：小屋访客锚点与门户（worldAnchors）', () => {
  it('home_entry_meal / home_table_meal 与座位锚点从现有 homeLayout / 实体注册表 / mapRegistry 派生', () => {
    const registry = homeBuiltInRegistry();
    const front = homeAnchorOf(registry, 'home:front-door-threshold:0', 'approach')!;
    const diningFront = homeAnchorOf(registry, 'home_dining', 'front')!;
    const chairRApproach = homeAnchorOf(registry, 'home_chair_r', 'approach')!;
    const chairLSeat = homeAnchorOf(registry, 'home_chair_l', 'seat')!;
    const chairRSeat = homeAnchorOf(registry, 'home_chair_r', 'seat')!;
    const entry = anchorPoint('home', 'home_entry_meal');
    const table = anchorPoint('home', 'home_table_meal');
    expect(HOME_DINING_SEATS.map(c => c.instanceId)).toEqual(['home_chair_l', 'home_chair_r']);
    const left = HOME_DINING_SEATS[0];
    const approach = anchorPoint('home', right.approachId);
    expect(anchorPoint('home', left.approachId)).toMatchObject(homeAnchorOf(registry, 'home_chair_l', 'approach')!.point);
    const seat1 = anchorPoint('home', left.seatId);
    const seat2 = anchorPoint('home', right.seatId);
    expect(entry).toMatchObject({ mapId: 'home', id: 'home_entry_meal', x: front.point.x, y: front.point.y, facing: 'down' });
    expect(table).toMatchObject({ mapId: 'home', id: 'home_table_meal', x: diningFront.point.x, y: diningFront.point.y });
    expect(approach).toMatchObject({ mapId: 'home', id: 'home_chair_r_approach', x: chairRApproach.point.x, y: chairRApproach.point.y });
    expect(seat1).toMatchObject({ x: chairLSeat.point.x, y: chairLSeat.point.y, facing: chairLSeat.facing });
    expect(seat2).toMatchObject({ x: chairRSeat.point.x, y: chairRSeat.point.y, facing: 'left' });
    // 与玩家门户同源：mapRegistry 的 home_front_door approach = 前门门槛实体的门内站位；town_to_home 的 approach = door_home
    expect(findPairedPortal('home', 'home_front_door')!.approach).toEqual({ x: entry!.x, y: entry!.y });
    const townDoor = anchorPoint('town', 'door_home');
    expect(townDoor).not.toBeNull();
    expect(findPairedPortal('town', 'town_to_home')!.approach).toEqual({ x: townDoor!.x, y: townDoor!.y });
    expect(registryAnchorPoint('town', fromRegistry('town:bld_home', 'door'))).toEqual(findPairedPortal('town', 'town_to_home')!.approach);
    for (const id of HOME_ANCHOR_IDS) {
      expect(anchorIdsOf('home'), id).toContain(id);
      const anchor = anchorPoint('home', id);
      expect(anchor, id).not.toBeNull();
      expect(anchor!.id, id).toBe(id);
    }
    expect(anchorPoint('home', 'home_missing')).toBeNull();
  });

  it('home_meal_in / home_meal_out：town ↔ home 成对门户，其它地图经小镇到 home，home 可原路离开', () => {
    const portalIn = NPC_PORTALS.find((p) => p.id === 'home_meal_in');
    const portalOut = NPC_PORTALS.find((p) => p.id === 'home_meal_out');
    expect(portalIn).toMatchObject({ from: { mapId: 'town', anchorId: 'door_home' }, to: { mapId: 'home', anchorId: 'home_entry_meal' } });
    expect(portalOut).toMatchObject({ from: { mapId: 'home', anchorId: 'home_entry_meal' }, to: { mapId: 'town', anchorId: 'door_home' } });
    for (const endpoint of [portalIn!.from, portalIn!.to, portalOut!.from, portalOut!.to]) {
      expect(anchorPoint(endpoint.mapId, endpoint.anchorId), `${endpoint.mapId}:${endpoint.anchorId}`).not.toBeNull();
    }
    expect(portalRoute('town', 'home')?.map((p) => p.id)).toEqual(['home_meal_in']);
    expect(portalRoute('home', 'town')?.map((p) => p.id)).toEqual(['home_meal_out']);
    expect(portalRoute('supermarket', 'home')?.map((p) => p.id)).toEqual(['market_out', 'home_meal_in']);
    expect(portalRoute('bank', 'home')?.map((p) => p.id)).toEqual(['bank_out', 'home_meal_in']);
    expect(portalRoute('hair_salon', 'home')?.map((p) => p.id)).toEqual(['hair_salon_out', 'home_meal_in']);
    expect(portalRoute('home', 'supermarket')?.map((p) => p.id)).toEqual(['home_meal_out', 'market_in']);
  });

  it('小屋真实路线：玄关 ↔ 餐桌 / 椅前站位在实体细格上可达，逐段不穿实体', () => {
    // 登记内置 extendedHome 注册表（场景挂载后的同一条登记路径），路线规划按实体几何复核
    registerNpcCollision(HOME_MAP_ID, homeBuiltInRegistry());
    const graph = graphOf(HOME_MAP_ID);
    expect(graph).not.toBeNull();
    const grid = npcGridOf(HOME_MAP_ID, 'npc_pedestrian')!;
    expect(grid).toBe(graph!.grid);
    const colliders = homeBuiltInRegistry().queryMapColliders(HOME_MAP_ID);

    for (const [from, to] of [
      ['home_entry_meal', 'home_table_meal'],
      ...HOME_DINING_SEATS.flatMap(c => [['home_entry_meal', c.approachId], [c.approachId, 'home_entry_meal']]),
    ] as const) {
      const walk = planAnchorWalk('home', from, to);
      expect(walk, `${from} -> ${to}`).not.toBeNull();
      if (!walk) continue;
      const start = anchorPoint('home', from)!;
      const end = anchorPoint('home', to)!;
      expect(walk.length).toBeGreaterThan(0);
      expect(walk.pts[0].x).toBeCloseTo(start.x, 6);
      expect(walk.pts[0].y).toBeCloseTo(start.y, 6);
      expect(walk.pts[walk.pts.length - 1].x).toBeCloseTo(end.x, 6);
      expect(walk.pts[walk.pts.length - 1].y).toBeCloseTo(end.y, 6);
      for (const pt of walk.pts) expect(isPixelPassable(grid, pt.x, pt.y), `${from}->${to} (${pt.x},${pt.y})`).toBe(true);
      for (let i = 1; i < walk.pts.length; i++) {
        expect(isSegmentClear(walk.pts[i - 1], walk.pts[i], NPC_FOOTPRINT, colliders), `${from}->${to} seg ${i}`).toBe(true);
      }
    }
    // worldNpcs.reachable 用的直接入口同样有路
    expect(worldRoutePlanner.plan('home', anchorPoint('home', 'home_entry_meal')!, anchorPoint('home', 'home_table_meal')!, 'npc_pedestrian')).not.toBeNull();
    // 未知锚点不悄悄换成别的点
    expect(planAnchorWalk('home', 'home_entry_meal', 'home_missing')).toBeNull();
  });
});

describe('66 T11：真实受邀居民从镇上走到小屋餐位坐下再离开（npcRuntime + npcActual + WorldNpcService）', () => {
  const t0 = at(10 * 60 + 30);

  function setup(): WorldNpcService {
    registerLeaseOwner({
      id: OWNER,
      labelEn: 'Home meal',
      labelZh: '小屋用餐',
      staff: null,
      customer: { kind: 'residents' },
      participantPolicyId: OWNER,
    });
    const svc = new WorldNpcService();
    svc.prewarm(['lin']);
    return svc;
  }

  /** 与 mealVisit.invite 完全同形的参与者申请 */
  const request = (taskId: string, chair = right) => ({
    venueId: OWNER,
    taskId,
    kind: 'resident_customer' as const,
    roleId: 'meal_guest',
    eligiblePolicyId: OWNER,
    candidates: ['lin'] as const,
    stops: [diningStop(chair)],
    final: 'stay' as const,
  });

  function checkSeatingFrames(chair: typeof right, frames: NpcPlacement[]) {
    expect(frames.some(p => p.leg.kind === 'sit')).toBe(true);
    const content = loadContent();
    vi.stubGlobal('document', { createElementNS: (_ns: string, tag: string) => {
      const node = new FakeSvgEl(tag);
      return Object.assign(node, { append: (...kids: FakeSvgEl[]) => kids.forEach(k => node.appendChild(k)) });
    } });
    // Replay the actual journey through both projection and SceneRenderer's pose lock.
    let frame = frames[0];
    vi.spyOn(worldNpcs, 'tick').mockImplementation(() => {});
    vi.spyOn(worldNpcs, 'setSeatTakenProvider').mockImplementation(() => {});
    vi.spyOn(worldNpcs, 'placement').mockImplementation(id => id === 'lin' ? frame : null);
    const renderer = new SceneRenderer({ svg: makeWorldSvg() as unknown as SVGSVGElement });
    const layer = new SceneNpcLayer({
      renderer, content, mapId: HOME_MAP_ID, actorProfile: HOME_INDOOR_PROFILE, onTap: () => {},
      seatContact: () => ({ kind: 'chair', facing: chair.seat.facing }), playerPos: () => chair.approach,
    });
    try {
      for (const [index, p] of frames.entries()) {
        frame = p;
        layer.sync(t0 + index * 100, 100);
        expect(renderer.getSnapshot('lin')).toMatchObject({
          x: p.x, y: p.y, facing: chair.seat.facing, gait: null, poseLocked: p.leg.kind === 'act',
        });
      }
      expect(renderer.getSnapshot('lin')).toMatchObject({ ...chair.seat, poseLocked: true });
    } finally {
      layer.dispose();
      renderer.dispose();
    }
  }

  it.each(HOME_DINING_SEATS)('lin 经玄关走到 $instanceId 坐下，再经原门户回小镇离席', (chair) => {
    const svc = setup();
    const speed = svc.timelineOf('lin')!.speed;
    const res = svc.requestParticipant(request('meal-1', chair), t0);
    expect(res).toMatchObject({ ok: true, handle: { npcId: 'lin', owner: OWNER, taskId: 'meal-1' } });
    if (!res.ok) return;

    const door = anchorPoint('town', 'door_home')!;
    const entry = anchorPoint('home', 'home_entry_meal')!;
    const seat = anchorPoint('home', chair.seatId)!;
    const grid = npcGridOf(HOME_MAP_ID, 'npc_pedestrian')!;
    const start = svc.placement('lin', t0)!;
    expect(start.mapId).toBe('town');
    expect(svc.schedulePlacement('lin', t0)!.mapId).toBe('town');

    let prev = start;
    let sawTownWalk = false;
    let fadedOutTown = false;
    let fadedInHome = false;
    let sawHomeWalk = false;
    let maxWalkStep = 0;
    let homeOffGrid = false;
    const seatingFrames: NpcPlacement[] = [];
    let seatedAt: number | null = null;
    for (let t = t0 + 100; t <= t0 + 180_000 && seatedAt === null; t += 100) {
      svc.tick(t, 100, prev.mapId === 'home' ? { mapId: 'home', player: { x: -9999, y: -9999 } } : { mapId: 'town', player: { x: -9999, y: -9999 } });
      const p = svc.placement('lin', t)!;
      if (p.mapId && prev.mapId && p.mapId !== prev.mapId) {
        // 换图只能经门户淡出 / 淡入，不允许同帧瞬移
        expect(prev.kind === 'fade' || p.kind === 'fade', `map changed outside a portal fade at ${t}`).toBe(true);
      }
      if (p.kind === 'walk' && prev.kind === 'walk' && p.mapId === prev.mapId) {
        maxWalkStep = Math.max(maxWalkStep, Math.hypot(p.x - prev.x, p.y - prev.y));
      }
      if (p.mapId === 'town' && p.kind === 'walk') sawTownWalk = true;
      if (p.kind === 'fade' && p.leg.kind === 'fade' && p.leg.dir === 'out' && p.mapId === 'town' && Math.hypot(p.x - door.x, p.y - door.y) < 1e-6) fadedOutTown = true;
      if (p.kind === 'fade' && p.leg.kind === 'fade' && p.leg.dir === 'in' && p.mapId === 'home' && Math.hypot(p.x - entry.x, p.y - entry.y) < 1e-6) fadedInHome = true;
      if (p.mapId === 'home' && p.kind === 'walk') {
        sawHomeWalk = true;
        if (!isPixelPassable(grid, p.x, p.y)) homeOffGrid = true;
      }
      if (p.mapId === HOME_MAP_ID && p.seat) seatingFrames.push(p);
      prev = p;
      if (svc.leaseSeated('lin', 'home', res.handle, t)) seatedAt = t;
    }
    expect(seatedAt, `lin 应在 180 秒内经 home_meal_in 走到 ${chair.instanceId} 坐稳；stuck=${JSON.stringify(svc.stats().stuck)}`).not.toBeNull();
    expect(sawTownWalk).toBe(true);
    expect(fadedOutTown).toBe(true);
    expect(fadedInHome).toBe(true);
    expect(sawHomeWalk).toBe(true);
    expect(homeOffGrid).toBe(false);
    expect(maxWalkStep).toBeGreaterThan(0);
    expect(maxWalkStep).toBeLessThanOrEqual(speed * 0.1 + 1e-6);

    // 坐下才算 seated：位置 = 选中餐椅真实座位；日程仍是小镇（未克隆、未改班表）
    expect(svc.schedulePlacement('lin', seatedAt!)!.mapId).toBe('town');
    const seated = svc.placement('lin', seatedAt!)!;
    expect(seated.mapId).toBe('home');
    expect(seated.kind).toBe('act');
    expect(seated.seat).toEqual(chair.reservation);
    expect(seated.facing).toBe(seat.facing);
    expect(seated.x).toBeCloseTo(seat.x, 6);
    expect(seated.y).toBeCloseTo(seat.y, 6);
    checkSeatingFrames(chair, seatingFrames);
    expect(svc.leaseSeated('lin', 'home', res.handle, seatedAt!)).toBe(true);

    // 离席：与 mealVisit.leaveWorldSeat 同形的续租，经 home_meal_out 回小镇 door_home 离场后释放租约
    const departure = svc.extendLease('lin', {
      owner: OWNER,
      handle: res.handle,
      stops: [{ mapId: 'town', anchorId: 'door_home', activity: 'leave' }],
      final: 'leave',
    }, seatedAt!);
    expect(departure).toMatchObject({ ok: true });
    if (!departure.ok) return;
    let leavePrev = seated;
    let sawStandUp = false;
    let fadedOutHome = false;
    let fadedInTown = false;
    let leaveMaxStep = 0;
    let leftHomeOffGrid = false;
    let releasedAt: number | null = null;
    for (let t = seatedAt! + 100; t <= seatedAt! + 180_000 && releasedAt === null; t += 100) {
      svc.tick(t, 100);
      const p = svc.placement('lin', t)!;
      if (p.mapId && leavePrev.mapId && p.mapId !== leavePrev.mapId) {
        expect(leavePrev.kind === 'fade' || p.kind === 'fade', `map changed outside a portal fade at ${t}`).toBe(true);
      }
      if (p.kind === 'walk' && leavePrev.kind === 'walk' && p.mapId === leavePrev.mapId) {
        leaveMaxStep = Math.max(leaveMaxStep, Math.hypot(p.x - leavePrev.x, p.y - leavePrev.y));
      }
      if (p.kind === 'walk' && p.mapId === 'home') {
        sawStandUp = true;
        if (!isPixelPassable(grid, p.x, p.y)) leftHomeOffGrid = true;
      }
      if (p.kind === 'fade' && p.leg.kind === 'fade' && p.leg.dir === 'out' && p.mapId === 'home' && Math.hypot(p.x - entry.x, p.y - entry.y) < 1e-6) fadedOutHome = true;
      if (p.kind === 'fade' && p.leg.kind === 'fade' && p.leg.dir === 'in' && p.mapId === 'town' && Math.hypot(p.x - door.x, p.y - door.y) < 1e-6) fadedInTown = true;
      leavePrev = p;
      if (!svc.hasLease('lin', t)) releasedAt = t;
    }
    expect(sawStandUp).toBe(true);
    expect(fadedOutHome).toBe(true);
    expect(fadedInTown).toBe(true);
    expect(leftHomeOffGrid).toBe(false);
    expect(leaveMaxStep).toBeGreaterThan(0);
    expect(leaveMaxStep).toBeLessThanOrEqual(speed * 0.1 + 1e-6);
    expect(releasedAt).not.toBeNull();
    expect(svc.hasLease('lin', releasedAt!)).toBe(false);
    expect(svc.schedulePlacement('lin', releasedAt!)!.mapId).toBe('town');

    // 释放后交还日程：从 hiddenAt（小镇门口）真实走回当前日程站点，不卡死
    let resumed = false;
    for (let t = releasedAt! + 100; t <= releasedAt! + 60_000; t += 100) {
      svc.tick(t, 100);
      const p = svc.placement('lin', t)!;
      if (p.mapId === 'town' && p.kind !== 'fade' && p.kind !== 'offstage') {
        resumed = true;
        break;
      }
    }
    expect(resumed).toBe(true);
    expect(svc.stats().stuck).toEqual([]);
  });

  it('租约丢失（endLease）后居民从餐椅起身，经原门户回小镇继续日程，不留卡死', () => {
    const svc = setup();
    const res = svc.requestParticipant(request('meal-2'), t0);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    let seatedAt: number | null = null;
    for (let t = t0 + 100; t <= t0 + 180_000 && seatedAt === null; t += 100) {
      svc.tick(t, 100);
      if (svc.leaseSeated('lin', 'home', res.handle, t)) seatedAt = t;
    }
    expect(seatedAt, `lin 应在 180 秒内走到小屋右餐椅坐稳；stuck=${JSON.stringify(svc.stats().stuck)}`).not.toBeNull();
    expect(svc.endLease('lin', res.handle)).toBe(true);
    expect(svc.hasLease('lin', seatedAt!)).toBe(false);

    // releaseLease 清掉 dest 但座位还在身上：下一步要能从座位经 approach 起身走出小屋，而不是卡在椅子里
    let sawHomeDeparture = false;
    let backInTown = false;
    for (let t = seatedAt! + 100; t <= seatedAt! + 120_000 && !backInTown; t += 100) {
      svc.tick(t, 100);
      const p = svc.placement('lin', t)!;
      if (p.mapId === 'home' && p.kind === 'walk') sawHomeDeparture = true;
      if (p.mapId === 'town' && p.kind !== 'fade' && p.kind !== 'offstage') backInTown = true;
    }
    expect(sawHomeDeparture).toBe(true);
    expect(backInTown).toBe(true);
    expect(svc.stats().stuck).toEqual([]);
    expect(svc.schedulePlacement('lin', seatedAt! + 60_000)!.mapId).toBe('town');
  });

  it('餐位被占时申请直接拒绝（BUSY），不抢座、不瞬移', () => {
    const svc = setup();
    svc.setSeatTakenProvider((benchId, seat) => benchId === right.instanceId && seat === right.reservation.seat);
    expect(svc.requestParticipant(request('meal-3'), t0)).toEqual({
      ok: false,
      code: 'BUSY',
      detail: 'seat home_chair_r:1 occupied',
    });
    expect(svc.hasLease('lin', t0)).toBe(false);
  });
});
