/**
 * 57 号 C13 / M1-3.3.10 / T11b：超市推车 / 补货车的动作兼容（doc57MarketCart）。
 *
 * 以前 `MarketSimulation.setCartGaitConstraint` 没有任何调用方：拿车 / 还车只翻场景自己的 hasCart，PlayerWalker 上的
 * no_skip 约束从来没在生产里生效。现在 MarketSimulation 每帧按 gateProvider（hasCart / hasRestockTrolley）对齐动作：
 * - 拿车 / 推补货车：动作 cart / trolley，步态按 gaitCompat 的公共表约束（禁蹦跳；开着 Skip 偏好时这一程有效步态降到 walk，偏好不动），
 *   身位换成车的组合身位（PUSHING_PLAYER_FOOTPRINT，比 PLAYER_FOOTPRINT 宽）；
 * - 还车：动作 free，偏好恢复（下一程照旧蹦跳），身位恢复 PLAYER_FOOTPRINT。
 * 全部经真实 SceneRuntime（捕获的 RAF 回调驱动 tick）和真实注册表核对。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SceneRuntime } from '../../../src/ui/scene/sceneRuntime';
import { SceneScope } from '../../../src/ui/scope';
import { MarketSimulation, type MarketGatePolicyProvider, type MarketSimCallbacks } from '../../../src/activities/supermarket/marketSimulation';
import { MARKET_ANCHORS, MARKET_MAP_ID, MARKET_SKU_SLOT_MAP, MARKET_STATION_MAP, MARKET_WORLD_H, MARKET_WORLD_W } from '../../../src/core/scene/supermarket/marketCatalog';
import { MARKET_CART_FORWARD_REACH, MARKET_GATE_OPENINGS, MARKET_PLAYER_CART_TAIL, MARKET_STAFF_TROLLEY_PROBE } from '../../../src/core/scene/supermarket/marketLayout';
import { PET_FOOTPRINT, PLAYER_FOOTPRINT, PUSHING_NPC_FOOTPRINT, PUSHING_PLAYER_FOOTPRINT, PUSHING_RADIUS, pushedBodyPoint } from '../../../src/core/scene/movement/actorFootprints';
import type { TraceInfo } from '../../../src/core/scene/movement/actorMovement';
import { GAIT_COMPAT, gaitConstraintOf } from '../../../src/core/scene/movement/gaitCompat';
import { moveSession } from '../../../src/core/scene/movement/movementIntent';
import { canOccupy, sweepMove } from '../../../src/core/scene/navigation/collision';
import { FakeSvgEl, parseFakeSvg } from '../../fakeSvg';
import { freshSave, loadContent } from '../../helpers';

/** 捕获 requestAnimationFrame：每个 frame() 跑一帧 SceneRuntime 的 tick → commit（SceneScope 每帧末尾会再排下一帧） */
function captureRaf(): { frame(dtMs?: number): void; restore(): void } {
  const callbacks: FrameRequestCallback[] = [];
  let nextId = 1;
  const origRaf = globalThis.requestAnimationFrame;
  const origCaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    callbacks.push(cb);
    return nextId++;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = (() => undefined) as typeof cancelAnimationFrame;
  return {
    frame(dtMs = 16): void {
      const cb = callbacks.shift();
      expect(cb).toBeTypeOf('function');
      cb!(dtMs);
    },
    restore(): void {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
    },
  };
}

/** 人物节点要的最小 DOM 替身：createElementNS 出来的节点支持 append / innerHTML（按 fakeSvg 解析）/ dataset / style */
class FakeDocEl extends FakeSvgEl {
  append(...nodes: FakeSvgEl[]): void {
    for (const n of nodes) this.appendChild(n);
  }
  set innerHTML(markup: string) {
    this.children.length = 0;
    const parsed = parseFakeSvg(markup, 'g');
    for (const child of parsed.children) this.appendChild(child);
  }
  get innerHTML(): string {
    return '';
  }
}

function installFakeDocument(): () => void {
  vi.stubGlobal('document', { createElementNS: (_ns: string, tag: string) => new FakeDocEl(tag) });
  return () => vi.unstubAllGlobals();
}

function makeSim(gate: MarketGatePolicyProvider, cb?: MarketSimCallbacks): { sim: MarketSimulation; scope: SceneScope; runtime: SceneRuntime } {
  const content = loadContent();
  const save = freshSave(content);
  const scope = new SceneScope();
  const runtime = new SceneRuntime({
    sceneId: 'supermarket',
    sessionId: 'sess-market-cart',
    scope,
    cameraBounds: { worldMinX: 0, worldMaxX: MARKET_WORLD_W, worldMinY: 0, worldMaxY: MARKET_WORLD_H, cameraAxes: 'xy', viewH: 360, defaultViewW: 518 },
  });
  const sim = new MarketSimulation({
    runtime,
    content,
    gateProvider: gate,
    cb,
    arrival: { point: { ...MARKET_ANCHORS.playerSpawn }, petPoint: { ...MARKET_ANCHORS.petSpawn }, facing: 'right' },
    playerArt: { look: { appearance: save.profile.appearance, outfit: save.profile.outfit } },
    pet: null,
  });
  // 场景挂载的最后一步：进入运行时（帧循环从这一刻起排 RAF）
  runtime.enter();
  return { sim, scope, runtime };
}

/**
 * 「走一程看步态」的目的地：入口开阔地上、储物柜和推车架之间的一块空地。
 * 储物柜贴着北墙（占地下沿 y = 186）之后，出生点（116, 180）正东那一条就是它的占地，不能再沿 y = 180 往东走。
 * 这里离出生点约 145 单位：够走一程，又不到自动小跑阈值（JOG_DISTANCE_THRESHOLD = 220）。
 */
const LOBBY_WALK_TARGET = { x: MARKET_ANCHORS.playerSpawn.x + 120, y: MARKET_ANCHORS.playerSpawn.y + 82 };

/** 目的地得是空手和推车都站得下的真实空地：不然下面量到的是寻路的兜底（挪到附近站位，或者 unreachable），不是步态 */
function expectOpenFloor(sim: MarketSimulation, target: { x: number; y: number }): void {
  const colliders = sim.entityGeometry.queryMapColliders(MARKET_MAP_ID);
  expect(canOccupy(target, PLAYER_FOOTPRINT, colliders), '空手站得下').toBe(true);
  expect(canOccupy(target, PUSHING_PLAYER_FOOTPRINT, colliders), '推车也站得下').toBe(true);
}

describe('57 号 C13：推购物车 / 补货车时的动作兼容（经 MarketSimulation.tick 按 gateProvider 对齐）', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    // 后进的先清：场景 / 运行时先在 RAF 替身还在的时候 dispose，再还原 globalThis
    for (const c of cleanups.splice(0).reverse()) c();
    moveSession.style = 'normal';
  });

  it('公共表：cart / trolley 固定双手 → 禁 skip、降到 walk；free 不限；映射到 PlayerWalker 的约束就是 no_skip / free', () => {
    expect(GAIT_COMPAT.cart.allowed).toEqual(['walk', 'run']);
    expect(GAIT_COMPAT.cart.degradeTo).toBe('walk');
    expect(GAIT_COMPAT.trolley).toBe(GAIT_COMPAT.cart);
    expect(GAIT_COMPAT.free.allowed).toEqual(['walk', 'run', 'skip']);
    expect(gaitConstraintOf('cart')).toBe('no_skip');
    expect(gaitConstraintOf('trolley')).toBe('no_skip');
    expect(gaitConstraintOf('free')).toBe('free');
    // 组合身位比人形宽，且仍是 player 层（门禁 / 碰撞层规则不变）；NPC 推车用同一半径、npc 层
    expect(PUSHING_RADIUS).toBe(18);
    expect(PUSHING_RADIUS).toBeGreaterThan(PLAYER_FOOTPRINT.radius);
    expect(PUSHING_PLAYER_FOOTPRINT.radius).toBeGreaterThan(PLAYER_FOOTPRINT.radius);
    expect(PUSHING_PLAYER_FOOTPRINT).toMatchObject({ radius: PUSHING_RADIUS, layer: 'player' });
    expect(PUSHING_PLAYER_FOOTPRINT.radius).toBeLessThan(PET_FOOTPRINT.radius + PLAYER_FOOTPRINT.radius);
    expect(PUSHING_NPC_FOOTPRINT).toMatchObject({ radius: PUSHING_RADIUS, layer: 'npc' });
    expect(PUSHING_NPC_FOOTPRINT.layer).toBe('npc');
    expect(PUSHING_NPC_FOOTPRINT).not.toBe(PUSHING_PLAYER_FOOTPRINT);
  });

  it('组合身位方向偏移：四向正负共用 pushedBodyPoint，玩家车尾 / 员工补货车探针 / 前探距离保持原数值', () => {
    const at = { x: 100, y: 200 };
    expect(pushedBodyPoint(at, 'right', 30)).toEqual({ x: 130, y: 200 });
    expect(pushedBodyPoint(at, 'left', 30)).toEqual({ x: 70, y: 200 });
    expect(pushedBodyPoint(at, 'down', 30)).toEqual({ x: 100, y: 230 });
    expect(pushedBodyPoint(at, 'up', 30)).toEqual({ x: 100, y: 170 });
    expect(pushedBodyPoint(at, 'right', -30)).toEqual({ x: 70, y: 200 });
    expect(pushedBodyPoint(at, 'left', -30)).toEqual({ x: 130, y: 200 });
    expect(pushedBodyPoint(at, 'down', -30)).toEqual({ x: 100, y: 170 });
    expect(pushedBodyPoint(at, 'up', -30)).toEqual({ x: 100, y: 230 });
    expect(pushedBodyPoint(at, 'down', 0)).toEqual(at);
    // 门探测偏移配置：玩家推车车尾在身后 20u，员工补货车探针在身前 36u；前探距离仍共用 MARKET_CART_FORWARD_REACH
    expect(MARKET_PLAYER_CART_TAIL).toBe(-20);
    expect(MARKET_STAFF_TROLLEY_PROBE).toBe(36);
    expect(MARKET_CART_FORWARD_REACH).toBe(64);
    expect(pushedBodyPoint(at, 'right', MARKET_PLAYER_CART_TAIL)).toEqual({ x: 80, y: 200 });
    expect(pushedBodyPoint(at, 'left', MARKET_PLAYER_CART_TAIL)).toEqual({ x: 120, y: 200 });
    expect(pushedBodyPoint(at, 'down', MARKET_PLAYER_CART_TAIL)).toEqual({ x: 100, y: 180 });
    expect(pushedBodyPoint(at, 'up', MARKET_PLAYER_CART_TAIL)).toEqual({ x: 100, y: 220 });
    expect(pushedBodyPoint(at, 'right', MARKET_STAFF_TROLLEY_PROBE)).toEqual({ x: 136, y: 200 });
    expect(pushedBodyPoint(at, 'left', MARKET_STAFF_TROLLEY_PROBE)).toEqual({ x: 64, y: 200 });
    expect(pushedBodyPoint(at, 'down', MARKET_STAFF_TROLLEY_PROBE)).toEqual({ x: 100, y: 236 });
    expect(pushedBodyPoint(at, 'up', MARKET_STAFF_TROLLEY_PROBE)).toEqual({ x: 100, y: 164 });
  });

  it('顾客只能走公共出口，未付点击出口解释 G2，直接点员工门仍说明员工权限', () => {
    cleanups.push(installFakeDocument());
    const raf = captureRaf();
    cleanups.push(() => raf.restore());
    const onGateBlocked = vi.fn();
    let paid = false;
    const { sim, scope } = makeSim({
      role: () => 'customer',
      hasCart: () => true,
      hasValidExitPermit: () => paid,
      hasUnpaidItems: () => !paid,
    }, { onGateBlocked });
    cleanups.push(() => scope.dispose());
    const staff = MARKET_GATE_OPENINGS.gate_staff_link;
    const checkout = MARKET_GATE_OPENINGS.gate_checkout_exit;
    sim.setPlayerPose(staff.before.x, staff.before.y, 'right');
    expect(sim.walkPlayerTo(MARKET_ANCHORS.exitTarget, { fixedStand: true })).toBe('blocked');
    expect(onGateBlocked).toHaveBeenLastCalledWith(expect.objectContaining({
      code: 'PAY_FIRST', messageEn: 'Please pay at the checkout first.',
    }));
    sim.walkPlayerThroughDoor('gate_staff_link', 1);
    expect(onGateBlocked).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'STAFF_ONLY' }));

    paid = true;
    onGateBlocked.mockClear();
    const onArrive = vi.fn();
    expect(sim.walkPlayerTo(MARKET_ANCHORS.exitTarget, { fixedStand: true, onArrive })).toBe('walking');
    let crossY: number | undefined;
    for (let frame = 0; frame < 600 && !onArrive.mock.calls.length; frame++) {
      const prev = sim.getPlayerPose();
      raf.frame((frame + 1) * 16);
      const next = sim.getPlayerPose();
      if (prev.x < checkout.linePos && next.x >= checkout.linePos) crossY = next.y;
    }
    expect(onGateBlocked).not.toHaveBeenCalled();
    expect(onArrive).toHaveBeenCalledOnce();
    expect(crossY).toBeGreaterThan(checkout.spanMin);
    expect(crossY).toBeLessThan(checkout.spanMax);
  });

  it.each(['apple', 'grape', 'bottled_water', 'egg'])('从门内实走借车，再推车走到边缘商品 %s', sku => {
    cleanups.push(installFakeDocument());
    const raf = captureRaf();
    cleanups.push(() => raf.restore());
    let hasCart = false;
    const onGateBlocked = vi.fn();
    const { sim, scope } = makeSim({
      role: () => 'customer',
      hasCart: () => hasCart,
      hasValidExitPermit: () => false,
      hasUnpaidItems: () => false,
    }, { onGateBlocked });
    cleanups.push(() => scope.dispose());
    let now = 1;
    const traceInfo = (): TraceInfo | undefined => (sim as unknown as {
      walker?: { motion?: { traceInfo?: TraceInfo } };
    }).walker?.motion?.traceInfo;
    const diagnose = (x: number, y: number) => JSON.stringify({
      pose: sim.getPlayerPose(),
      target: { x, y },
      traceInfo: traceInfo() ?? null,
    });
    const walk = (x: number, y: number, fixedStand: boolean, initialDt: number) => {
      const onArrive = vi.fn();
      const onUnreachable = vi.fn();
      expect(sim.walkPlayerTo({ x, y }, { onArrive, onUnreachable, fixedStand })).toBe('walking');
      for (let frame = 0; frame < 1300 && !onArrive.mock.calls.length && !onUnreachable.mock.calls.length; frame++) {
        // Exercise uneven intervals observed during a camera transition.
        now += frame % 6 === 0 ? initialDt : 17;
        raf.frame(now);
      }
      expect(onUnreachable, diagnose(x, y)).not.toHaveBeenCalled();
      expect(onArrive, diagnose(x, y)).toHaveBeenCalledOnce();
    };
    const rack = MARKET_STATION_MAP.get('cart_rack')!;
    walk(rack.standX, rack.standY, false, 41);
    hasCart = true;
    raf.frame(now += 17);
    expect(sim.playerFootprint).toBe(PUSHING_PLAYER_FOOTPRINT);
    if (sku === 'bottled_water') {
      const apple = MARKET_SKU_SLOT_MAP.get('apple')!;
      walk(apple.standX, apple.standY, true, 42);
    }
    if (sku === 'egg') {
      const tomato = MARKET_SKU_SLOT_MAP.get('tomato')!;
      walk(tomato.standX, tomato.standY, true, 42);
    }
    const slot = MARKET_SKU_SLOT_MAP.get(sku)!;
    walk(slot.standX, slot.standY, true, 42);
    expect(sim.hasEnteredSalesFloor()).toBe(true);
    expect(onGateBlocked).not.toHaveBeenCalled();
    expect(Math.hypot(sim.getPlayerPose().x - slot.standX, sim.getPlayerPose().y - slot.standY)).toBeLessThanOrEqual(6);
  });

  it('空手进场：动作 free、身位 PLAYER_FOOTPRINT；拿着车进场（第一帧之前）就已经是 cart', () => {
    const uninstall = installFakeDocument();
    cleanups.push(uninstall);
    const raf = captureRaf();
    cleanups.push(() => raf.restore());
    let cart = false;
    const { sim, scope } = makeSim({ role: () => 'customer', hasCart: () => cart, hasValidExitPermit: () => false, hasUnpaidItems: () => false });
    cleanups.push(() => scope.dispose());
    expect(sim.moveAction).toBe('free');
    expect(sim.playerFootprint).toBe(PLAYER_FOOTPRINT);
    cart = true;
    // 拿车发生在帧外：下一帧 tick 一开始就对齐
    raf.frame(16);
    expect(sim.moveAction).toBe('cart');
    expect(sim.playerFootprint).toBe(PUSHING_PLAYER_FOOTPRINT);
    const late = makeSim({ role: () => 'customer', hasCart: () => true, hasValidExitPermit: () => false, hasUnpaidItems: () => false });
    cleanups.push(() => late.scope.dispose());
    expect(late.sim.moveAction).toBe('cart');
  });

  it('推车时禁蹦跳：开着 Skip 偏好，推车走的这一程不蹦跳（有效步态 walk / run），偏好不动；还车后下一程照旧蹦跳', () => {
    const uninstall = installFakeDocument();
    cleanups.push(uninstall);
    const raf = captureRaf();
    cleanups.push(() => raf.restore());
    moveSession.style = 'skip';
    let cart = true;
    const { sim, scope } = makeSim({ role: () => 'customer', hasCart: () => cart, hasValidExitPermit: () => false, hasUnpaidItems: () => false });
    cleanups.push(() => scope.dispose());
    raf.frame(16);
    expect(sim.moveAction).toBe('cart');
    // 推车走一程：从出生点往东南走到入口开阔地（够远，但不到自动小跑阈值也不强跑）
    expectOpenFloor(sim, LOBBY_WALK_TARGET);
    const status = sim.walkPlayerTo(LOBBY_WALK_TARGET, { arrivalFacing: 'keep_last' });
    expect(status).toBe('walking');
    raf.frame(16);
    expect(sim.isPlayerMoving()).toBe(true);
    expect(sim.playerSkipping).toBe(false);
    expect(sim.playerGait).not.toBe('skip');
    expect(moveSession.style).toBe('skip');
    // 还车：场景把 hasCart 翻回去，下一帧动作回 free、身位回 PLAYER_FOOTPRINT；再走一程，Skip 偏好恢复生效
    sim.cancelWalk();
    cart = false;
    raf.frame(16);
    expect(sim.moveAction).toBe('free');
    expect(sim.playerFootprint).toBe(PLAYER_FOOTPRINT);
    expect(sim.walkPlayerTo(LOBBY_WALK_TARGET, { arrivalFacing: 'keep_last' })).toBe('walking');
    raf.frame(16);
    expect(sim.playerSkipping).toBe(true);
    expect(sim.playerGait).toBe('skip');
    expect(moveSession.style).toBe('skip');
  });

  it('员工推补货车（hasRestockTrolley）和购物车同一套：动作 trolley、禁蹦跳、组合身位；放下补货车恢复', () => {
    const uninstall = installFakeDocument();
    cleanups.push(uninstall);
    const raf = captureRaf();
    cleanups.push(() => raf.restore());
    moveSession.style = 'skip';
    let trolley = false;
    const { sim, scope } = makeSim({ role: () => 'employee', hasCart: () => false, hasRestockTrolley: () => trolley, hasValidExitPermit: () => true, hasUnpaidItems: () => false });
    cleanups.push(() => scope.dispose());
    expectOpenFloor(sim, LOBBY_WALK_TARGET);
    expect(sim.walkPlayerTo(LOBBY_WALK_TARGET, { arrivalFacing: 'keep_last' })).toBe('walking');
    raf.frame(16);
    expect(sim.playerSkipping).toBe(true);
    sim.cancelWalk();
    trolley = true;
    raf.frame(16);
    expect(sim.moveAction).toBe('trolley');
    expect(sim.playerFootprint).toBe(PUSHING_PLAYER_FOOTPRINT);
    expect(sim.walkPlayerTo(LOBBY_WALK_TARGET, { arrivalFacing: 'keep_last' })).toBe('walking');
    raf.frame(16);
    expect(sim.playerSkipping).toBe(false);
    expect(sim.playerGait).not.toBe('skip');
    // 没给 hasRestockTrolley 的调用方（旧场景）按没推补货车算
    const plain = makeSim({ role: () => 'employee', hasCart: () => false, hasValidExitPermit: () => true, hasUnpaidItems: () => false });
    cleanups.push(() => plain.scope.dispose());
    expect(plain.sim.moveAction).toBe('free');
  });

  it('组合身位真的进了碰撞上下文：同一面货架，推车的人比空手的人早 7 个单位被挡住（扫掠对着同一份注册表）', () => {
    const uninstall = installFakeDocument();
    cleanups.push(uninstall);
    const { sim, scope } = makeSim({ role: () => 'customer', hasCart: () => true, hasValidExitPermit: () => false, hasUnpaidItems: () => false });
    cleanups.push(() => scope.dispose());
    const registry = sim.entityGeometry;
    expect(registry.listInstances(MARKET_MAP_ID).length).toBeGreaterThan(50);
    const colliders = registry.queryMapColliders(MARKET_MAP_ID, { minX: 580, minY: 388, maxX: 700, maxY: 508 });
    // 65 号蔬果中岛占地 y=368..424，从公共过道向北扫掠。
    const onFoot = sweepMove({ x: 640, y: 476 }, { x: 0, y: -60 }, PLAYER_FOOTPRINT, colliders);
    const withCart = sweepMove({ x: 640, y: 476 }, { x: 0, y: -60 }, sim.playerFootprint, colliders);
    expect(onFoot.blocked && withCart.blocked).toBe(true);
    expect(onFoot.pos.y).toBeCloseTo(424 + PLAYER_FOOTPRINT.radius + 0.01, 1);
    expect(withCart.pos.y).toBeCloseTo(424 + PUSHING_RADIUS + 0.01, 1);
    expect(withCart.pos.y - onFoot.pos.y).toBeCloseTo(PUSHING_RADIUS - PLAYER_FOOTPRINT.radius, 5);
  });

  it('卸载：经运行时登记的注册表随 SceneRuntime.dispose 清空（超市 53 个实例 + 定义留下的只有注册表里的定义）', () => {
    const uninstall = installFakeDocument();
    cleanups.push(uninstall);
    const raf = captureRaf();
    cleanups.push(() => raf.restore());
    const { sim, scope, runtime } = makeSim({ role: () => 'customer', hasCart: () => false, hasValidExitPermit: () => false, hasUnpaidItems: () => false });
    raf.frame(16);
    expect(runtime.geometry.registry.listInstances(MARKET_MAP_ID).length).toBe(sim.entityGeometry.listInstances(MARKET_MAP_ID).length);
    scope.dispose();
    expect(runtime.geometry.registry.listInstances(MARKET_MAP_ID)).toHaveLength(0);
    expect(runtime.geometry.registry.queryMapColliders(MARKET_MAP_ID)).toHaveLength(0);
  });
});
