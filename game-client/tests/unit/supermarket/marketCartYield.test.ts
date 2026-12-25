/**
 * 超市双车迎面让路回归：
 * - 玩家推购物车走固定站位接近（与 SKU 接近同款 strictArrival / reachTolerance=6）迎面遇上带车来访顾客；
 * - 不关闭碰撞、不瞬移、不放宽到达容差：访客经公共 findYieldRoute 短暂侧移后回到原参观站，玩家到达不报不可达；
 * - actorYield 请求只由明确阻挡的访客接手，侧移全程不穿透静态货架、不违反有向门禁 / 访问许可，暂停者不接手。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarketSimulation, type MarketGatePolicyProvider } from '../../../src/activities/supermarket/marketSimulation';
import { SceneRuntime } from '../../../src/ui/scene/sceneRuntime';
import { SceneScope } from '../../../src/ui/scope';
import { humanPresetLook } from '../../../src/core/actor/humanLooks';
import {
  MARKET_ANCHORS,
  MARKET_CAMERA_BOUNDS,
  MARKET_MAP_ID,
  MARKET_SKU_SLOT_MAP,
  buildMarketEntityNav,
  buildMarketEntityRegistry,
} from '../../../src/core/scene/supermarket/marketCatalog';
import { MARKET_NPC_STANDS } from '../../../src/core/scene/supermarket/marketLayout';
import { MarketDoors } from '../../../src/core/scene/supermarket/marketDoors';
import { PUSHING_NPC_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { canOccupy, segmentPointDistance, type ActorFootprint } from '../../../src/core/scene/navigation/collision';
import { OccupancyManager } from '../../../src/core/scene/navigation/spatialAnchors';
import { npcActorId, npcSegmentAllowed } from '../../../src/core/scene/actor/npcRuntime';
import { MARKET_VISITORS } from '../../../src/core/scene/actor/npcSchedules';
import { planMarketVisit } from '../../../src/core/scene/supermarket/marketVisitorPlan';
import { localDaySeconds, worldClock } from '../../../src/core/scene/clock/worldClock';
import type { Vec2 } from '../../../src/core/home/roomNav';
import {
  WorldNpcService,
  parseVisitorId,
  registerVenueNpcCollision,
  unregisterVenueNpcCollision,
  worldNpcs,
} from '../../../src/ui/scene/actor/worldNpcs';
import { FakeSvgEl, parseFakeSvg } from '../../fakeSvg';
import { freshSave, loadContent } from '../../helpers';

class FakeDocEl extends FakeSvgEl {
  override get classList() {
    return {
      add: (...cls: string[]) => cls.forEach(c => this.classes.add(c)),
      remove: (...cls: string[]) => cls.forEach(c => this.classes.delete(c)),
      toggle: (cls: string, force?: boolean) => {
        const on = force ?? !this.classes.has(cls);
        if (on) this.classes.add(cls); else this.classes.delete(cls);
      },
      contains: (cls: string) => this.classes.has(cls),
    };
  }
  append(...nodes: FakeSvgEl[]): void { for (const n of nodes) this.appendChild(n); }
  set innerHTML(markup: string) {
    this.children.length = 0;
    for (const child of parseFakeSvg(markup, 'g').children) this.appendChild(child);
  }
  get innerHTML(): string { return ''; }
}

const cleanups: Array<() => void> = [];

function stubDom() {
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    setTimeout: () => 1,
    clearTimeout: () => undefined,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  }));
  vi.stubGlobal('document', {
    documentElement: { dataset: {} },
    createElementNS: (_ns: string, tag: string) => new FakeDocEl(tag),
  });
}

/** 选一位单独到店、先逛蔬果再去下一架（迎面往东侧货架走）的确定性盐值；坐标与站位全部取自配置。 */
function singleCartPlan(clockMs: number) {
  const local = localDaySeconds(clockMs);
  for (let salt = 1; salt < 4000; salt++) {
    const plan = planMarketVisit({
      dayKey: local.dayKey, seconds: local.seconds, visitSeq: 1, salt, presets: MARKET_VISITORS.presets,
    });
    const first = plan.visitors[0];
    if (plan.visitors.length === 1 && first?.slot === 0 && first.routeId === 'V1' && first.stops[1]) {
      return { salt, nextStopAt: first.stops[1]!.at };
    }
  }
  throw new Error('no single-visitor V1 plan found');
}

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  unregisterVenueNpcCollision(MARKET_MAP_ID);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('超市双车迎面走动让路', () => {
  it('玩家推车固定站位去苹果、访客推车迎面经过货架下方：访客侧移后恢复原站，玩家按原容差到达且不报不可达', () => {
    stubDom();
    let clockMs = Date.UTC(2026, 11, 21, 2, 7, 0); // 2026-12-21 10:07 Asia/Shanghai（与 65 号用例同一营业时间）
    vi.spyOn(worldClock, 'now').mockImplementation(() => clockMs);
    vi.spyOn(worldClock, 'realNow').mockImplementation(() => clockMs);
    vi.spyOn(performance, 'now').mockImplementation(() => clockMs);

    const content = loadContent();
    const save = freshSave(content);
    const scope = new SceneScope();
    const runtime = new SceneRuntime({ sceneId: MARKET_MAP_ID, sessionId: 'cart-yield-test', scope, cameraBounds: MARKET_CAMERA_BOUNDS });
    const gateProvider: MarketGatePolicyProvider = {
      role: () => 'customer',
      hasCart: () => true,
      pushingCart: () => true,
      hasValidExitPermit: () => false,
      hasUnpaidItems: () => true,
    };
    const sim = new MarketSimulation({
      runtime,
      content,
      gateProvider,
      arrival: { point: { ...MARKET_ANCHORS.playerSpawn }, petPoint: { ...MARKET_ANCHORS.petSpawn }, facing: 'right' },
      playerArt: { look: { appearance: save.profile.appearance, outfit: save.profile.outfit } },
      pet: null,
      random: () => 0.5,
      cb: {},
    });
    const pick = singleCartPlan(clockMs);
    const endVisit = worldNpcs.beginMarketVisit(1, (id) => Boolean(humanPresetLook(content, id)), clockMs, pick.salt);
    cleanups.push(() => {
      endVisit();
      sim.dispose();
      scope.dispose();
    });

    const tick = (sim as unknown as { tick(ms: number): void }).tick.bind(sim);
    const step = (dtMs: number) => {
      clockMs += dtMs;
      tick(dtMs);
    };
    const placement = (id: string) => worldNpcs.placement(id, clockMs);

    // 先让访客在首架浏览完并真的推车走向下一架（首架在蔬果、次架在其东侧）
    step(40);
    const visitorId = worldNpcs.visitorsNow(MARKET_MAP_ID, clockMs).find(id => parseVisitorId(id)?.identity?.slot === 0)!;
    expect(visitorId).toBeTruthy();
    expect(worldNpcs.marketVisitorHasCart(visitorId)).toBe(true);

    let walkingToNext = false;
    for (let elapsed = 0; elapsed < 16_000 && !walkingToNext; elapsed += 40) {
      step(40);
      const p = placement(visitorId);
      walkingToNext = Boolean(p && p.kind === 'walk' && p.leg.kind === 'walk' && p.leg.to.anchorId === pick.nextStopAt);
    }
    expect(walkingToNext, '访客带车从首架出发走向下一架').toBe(true);
    const visitorStart = placement(visitorId)!;
    expect(worldNpcs.marketVisitorHasCart(visitorId)).toBe(true);

    // 玩家推车从访客前方迎面走来，去苹果 SKU 的固定站位（approachSku 的 reachTolerance=6 → fixedStand + strictArrival）
    sim.setPlayerPose(visitorStart.x + 150, MARKET_NPC_STANDS.m_grocery.y, 'left');
    expect(sim.moveAction).toBe('cart');
    expect(sim.playerFootprint.radius).toBe(18);

    const apple = MARKET_SKU_SLOT_MAP.get('apple')!;
    const stand = { x: apple.standX, y: apple.standY };
    let arrived = 0;
    let unreachable = 0;
    const status = sim.walkPlayerTo(stand, {
      fixedStand: true,
      reachTolerance: 6,
      arrivalFacing: 'look_at',
      faceX: apple.x,
      onArrive: () => { arrived += 1; },
      onUnreachable: () => { unreachable += 1; },
    });
    expect(status).toBe('walking');

    const dt = 20;
    const aisleFrom = { x: visitorStart.x, y: MARKET_NPC_STANDS.m_grocery.y };
    let minPairDistance = Infinity;
    let maxNpcStep = 0;
    let maxRouteOffset = 0;
    let prevNpc = { x: visitorStart.x, y: visitorStart.y };
    for (let elapsed = 0; elapsed < 12_000 && arrived === 0; elapsed += dt) {
      step(dt);
      const after = placement(visitorId)!;
      const player = sim.getPlayerPose();
      maxNpcStep = Math.max(maxNpcStep, Math.hypot(after.x - prevNpc.x, after.y - prevNpc.y));
      prevNpc = { x: after.x, y: after.y };
      minPairDistance = Math.min(minPairDistance, Math.hypot(player.x - after.x, player.y - after.y));
      maxRouteOffset = Math.max(maxRouteOffset, segmentPointDistance(aisleFrom, stand, { x: after.x, y: after.y }));
    }

    expect(unreachable, '推车迎面让路中不报不可达').toBe(0);
    expect(arrived, '玩家推车绕过侧移访客到达苹果固定站位').toBe(1);
    const finalPlayer = sim.getPlayerPose();
    expect(Math.hypot(finalPlayer.x - stand.x, finalPlayer.y - stand.y)).toBeLessThanOrEqual(6);
    expect(maxNpcStep, '访客侧移按步速连续移动，无瞬移').toBeLessThan(6);
    expect(minPairDistance, '双车保持硬碰撞，不互相穿透').toBeGreaterThan(20);
    expect(minPairDistance, '确实发生了近距离迎面相遇，不是空场景走过场').toBeLessThan(70);
    expect(maxRouteOffset, '访客真实离开玩家接近路线走廊侧让，不是原地不动').toBeGreaterThan(25);

    // 玩家到达释放让路后，访客回到自己这一趟原本的下一站（而不是停在让路点、跳站或改去别的货架）
    let resumedOriginal = false;
    for (let elapsed = 0; elapsed < 16_000 && !resumedOriginal; elapsed += 40) {
      step(40);
      const p = placement(visitorId);
      resumedOriginal = Boolean(p && p.kind === 'act' && p.leg.kind === 'act' && p.leg.at.anchorId === pick.nextStopAt);
    }
    expect(resumedOriginal, '让路结束后访客回到原目标站').toBe(true);
  });

  it('actorYield 请求只接手明确阻挡访客，让路全程守住门禁、静态碰撞与暂停边界，释放后可复原', () => {
    let nowMs = Date.parse('2026-12-21T00:10:00Z'); // 08:10 的在场访客
    vi.spyOn(worldClock, 'now').mockImplementation(() => nowMs);

    const registry = buildMarketEntityRegistry();
    registerVenueNpcCollision(MARKET_MAP_ID, registry, buildMarketEntityNav(registry).inflated);
    const doors = new MarketDoors();
    const world = new WorldNpcService([]);
    const unbind = world.bindMarketDoorMotion(doors, new OccupancyManager());
    const endVisit = world.beginMarketVisit(1, () => true, nowMs, 42);
    cleanups.push(() => {
      endVisit();
      unbind();
    });

    const farPlayer = { x: 60, y: 120 };
    const drive = (ms: number, view: { mapId: string; player: Vec2; playerRoute?: readonly Vec2[] }, each?: () => void) => {
      for (let elapsed = 0; elapsed < ms; elapsed += 20) {
        nowMs += 20;
        world.tick(nowMs, 20, view);
        each?.();
      }
    };
    drive(20, { mapId: MARKET_MAP_ID, player: farPlayer });
    const id = world.visitorsNow(MARKET_MAP_ID, nowMs)[0]!;
    expect(id).toBeTruthy();

    let pushingAndWalking = false;
    for (let elapsed = 0; elapsed < 25_000 && !pushingAndWalking; elapsed += 50) {
      drive(50, { mapId: MARKET_MAP_ID, player: farPlayer });
      const p = world.placement(id, nowMs);
      // 营业开始时可能已在场内。只在两车脚点都可站、且正往果蔬架走的过道中发起请求。
      if (!p || p.leg.kind !== 'walk' || !world.marketVisitorHasCart(id)) continue;
      const target = MARKET_NPC_STANDS.m_produce;
      const player = { x: p.x - 36, y: p.y };
      pushingAndWalking = p.leg.to.anchorId === 'm_produce' && p.x > target.x + 120 && p.x < target.x + 180 &&
        canOccupy(player, PUSHING_NPC_FOOTPRINT, registry.queryMapColliders(MARKET_MAP_ID));
    }
    expect(pushingAndWalking, '访客正推车经过果蔬货架前的过道').toBe(true);

    // 明确指定别的 blockers：绝不冒领接手
    const p0 = world.placement(id, nowMs)!;
    const bogusReq = {
      point: { x: p0.x, y: p0.y }, from: { x: p0.x - 30, y: p0.y }, clearance: 50, blockers: [npcActorId(`${id}:other`)],
    };
    expect(world.requestMarketActorYield(bogusReq)).toBe(false);

    // 暂停中的访客不接手；恢复后才接手
    world.pause(id, 'talk', nowMs + 5_000, nowMs);
    const req = {
      point: { x: p0.x, y: p0.y }, from: { x: p0.x - 36, y: p0.y }, clearance: 50, blockers: [npcActorId(id)],
    };
    const playerPos = req.from;
    const playerRoute = [{ x: p0.x + 120, y: p0.y }];
    // 与实际会话一致，请求让路前先把玩家当帧路线同步给世界，不能只提供途中阻挡点。
    drive(20, { mapId: MARKET_MAP_ID, player: playerPos, playerRoute });
    expect(world.requestMarketActorYield(req)).toBe(false);
    world.resume(id, 'talk');
    expect(world.requestMarketActorYield(req)).toBe(true);

    const fp: ActorFootprint = PUSHING_NPC_FOOTPRINT;
    const permit = false; // 尚未结账放行：与访客实际移动相同的门禁口径
    const lineFrom = { x: p0.x - 40, y: p0.y };
    const lineTo = { x: p0.x + 60, y: p0.y };
    let prev: Vec2 = { x: p0.x, y: p0.y };
    let maxOffset = 0;
    let maxStep = 0;
    let gateViolations = 0;
    let staticPenetrations = 0;

    drive(3_000, { mapId: MARKET_MAP_ID, player: playerPos, playerRoute }, () => {
      const cur = world.placement(id, nowMs)!;
      const point = { x: cur.x, y: cur.y };
      maxStep = Math.max(maxStep, Math.hypot(point.x - prev.x, point.y - prev.y));
      maxOffset = Math.max(maxOffset, segmentPointDistance(lineFrom, lineTo, point));
      if (!npcSegmentAllowed(MARKET_MAP_ID, 'npc_pedestrian', prev, point, permit, fp.radius) ||
          doors.blocks(npcActorId(id), prev, point, fp.radius)) gateViolations += 1;
      const bounds = { minX: point.x - fp.radius, minY: point.y - fp.radius, maxX: point.x + fp.radius, maxY: point.y + fp.radius };
      if (!canOccupy(point, fp, registry.queryMapColliders(MARKET_MAP_ID, bounds))) staticPenetrations += 1;
      prev = point;
    });

    expect(maxOffset, '接手后访客沿让路路线真实离开原位置侧移').toBeGreaterThan(20);
    expect(maxStep, '侧移按原步速连续推进，不瞬移').toBeLessThan(6);
    expect(gateViolations, '让路途中不穿禁止门禁或关闭门扇').toBe(0);
    expect(staticPenetrations, '让路全程不穿透货架 / 墙体静态碰撞').toBe(0);

    world.releaseMarketActorYield();
    const originalStand = MARKET_NPC_STANDS.m_produce;
    const atRelease = world.placement(id, nowMs)!;
    const distBefore = Math.hypot(atRelease.x - originalStand.x, atRelease.y - originalStand.y);
    let minDistAfter = distBefore;
    let maxResumeStep = 0;
    let reachedOriginalStop = false;
    drive(3_000, { mapId: MARKET_MAP_ID, player: farPlayer }, () => {
      const cur = world.placement(id, nowMs)!;
      maxResumeStep = Math.max(maxResumeStep, Math.hypot(cur.x - prev.x, cur.y - prev.y));
      prev = { x: cur.x, y: cur.y };
      minDistAfter = Math.min(minDistAfter, Math.hypot(cur.x - originalStand.x, cur.y - originalStand.y));
      if (cur.kind === 'act' && cur.leg.kind === 'act' && cur.leg.at.anchorId === 'm_produce') reachedOriginalStop = true;
    });
    expect(reachedOriginalStop || minDistAfter < distBefore - 50, '释放让路后访客继续走回原目标站').toBe(true);
    expect(maxResumeStep, '恢复原站同样连续走路、不瞬移').toBeLessThan(6);
  });
});
