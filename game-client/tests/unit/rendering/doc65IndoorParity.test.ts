import { MARKET_GATE_OPENINGS, MARKET_STATION_LAYOUT } from '../../../src/core/scene/supermarket/marketLayout';
import { describe, expect, it, vi } from 'vitest';
import { build2DNavGrid } from '../../../src/core/home/roomNav';
import { MarketSimulation, type MarketGatePolicyProvider } from '../../../src/activities/supermarket/marketSimulation';
import { RoomSimulation } from '../../../src/activities/home/roomSimulation';
import { SceneRuntime } from '../../../src/ui/scene/sceneRuntime';
import { SceneScope } from '../../../src/ui/scope';
import { FakeSvgEl } from '../../fakeSvg';
import { loadContent } from '../../helpers';
import { PlayerWalker } from '../../../src/core/scene/movement/actorMovement';
import { PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { EntityGeometryRegistry } from '../../../src/core/scene/entityRegistry';
import { HOME_INDOOR_PROFILE } from '../../../src/core/scene/actor/indoorActorProfile';
import { stepIndoorHandHold } from '../../../src/core/scene/movement/indoorMotion';
import { MARKET_CAMERA_BOUNDS } from '../../../src/core/scene/supermarket/marketCatalog';
import { GroundTapRecognizer, MoveSession, moveSession } from '../../../src/core/scene/movement/movementIntent';
import { computeCameraMetrics, HOME_CAMERA_BOUNDS, indoorFollowTarget, INDOOR_CAMERA_HOLD_MS } from '../../../src/ui/interaction/sceneCamera';
import { IndoorPointer, indoorGroundTap } from '../../../src/ui/scene/interaction/indoorControls';
import { actorWorldBounds } from '../../../src/ui/scene/actor/worldActorNode';

function pointer(x: number, y: number, id = 1, timeStamp = 0): PointerEvent {
  return { clientX: x, clientY: y, pointerId: id, pointerType: 'touch', timeStamp } as PointerEvent;
}

const grid = build2DNavGrid({ originX: 0, originY: 0, cols: 60, rows: 45, cellSize: 20, defaultWalkable: true });

describe('65 号室内统一角色、触摸和移动', () => {
  it('相同逻辑舞台产生相同角色比例与脚点，原室外比例保持', () => {
    const home = computeCameraMetrics(1180, 820, HOME_CAMERA_BOUNDS);
    const market = computeCameraMetrics(1180, 820, MARKET_CAMERA_BOUNDS);
    expect(market.viewW).toBeCloseTo(home.viewW, 4);
    expect(market.scale).toBeCloseTo(home.scale, 4);
    const art = actorWorldBounds('human', undefined, HOME_INDOOR_PROFILE);
    expect(art.offsetX).toBeCloseTo(-160 * .33, 3);
    expect(art.offsetY).toBeCloseTo(-360 * .33, 3);
    expect(art.height).toBeCloseTo(132, 3);
    expect(actorWorldBounds('human').height).toBeCloseTo(106, 3);
    const center = indoorFollowTarget({ x: 800, y: 330 }, market);
    expect((330 - center.y) / market.viewH).toBeCloseTo(.62, 4);
    expect(INDOOR_CAMERA_HOLD_MS).toEqual({ pan: 4000, focus: 4500 });
  });

  it.each([[459, 23, 'double'], [460, 24, 'double'], [461, 23, 'single'], [459, 25, 'single']] as const)
  ('%i ms 与 %i px 的点按结果在横竖屏旋转中相同', (gap, distance, result) => {
    const landscape = new GroundTapRecognizer();
    const portrait = new GroundTapRecognizer();
    const rotated = { rotationDeg: 90, viewportW: 820 } as const;
    landscape.tap(indoorGroundTap(pointer(200, 20), 'home', null, 1000));
    portrait.tap(indoorGroundTap(pointer(800, 200), 'supermarket', rotated, 1000));
    expect(landscape.tap(indoorGroundTap(pointer(200 + distance, 20), 'home', null, 1000 + gap))).toBe(result);
    expect(portrait.tap(indoorGroundTap(pointer(800, 200 + distance), 'supermarket', rotated, 1000 + gap))).toBe(result);
  });

  it('按下目标决定动作，隔绝商品拖动和焦点平移', () => {
    const body = new IndoorPointer(pointer(50, 50), 'player', 90, true);
    expect(body.move(pointer(50, 58)).started).toBe(false);
    expect(body.move(pointer(50, 59)).started).toBe(true);
    expect(body.claim).toBe('hand_hold');
    const item = new IndoorPointer(pointer(50, 50), 'object', 0, true);
    item.move(pointer(80, 80));
    expect(item.claim).toBe('item_drag');
    const floor = new IndoorPointer(pointer(50, 50), 'ground', 0, true);
    expect(floor.move(pointer(50, 61)).delta).toEqual({ x: 0, y: 11 });
    expect(floor.claim).toBe('camera_pan');
  });

  it.each([0, 90] as const)('%i° 可滑物件与长按商品归属锁定，经过相邻目标不改意图', rotation => {
    const at = (x: number, ms: number, id = 1) => rotation === 0 ? pointer(x, 0, id, ms) : pointer(0, x, id, ms);
    for (let i = 0; i < 100; i++) {
      for (const hit of ['fixed', 'hold'] as const) {
        const target = new IndoorPointer(at(0, 0), hit, rotation, true);
        let dx = 0;
        for (const x of [6, 7, 9, 10, 60, 39, -40, 120]) {
          const result = target.move(at(x, 100));
          if (target.claim === 'camera_pan') dx += result.delta.x;
          expect(result.lifted).toBe(false);
        }
        expect(dx).toBe(120);
        expect(target.claim).toBe('camera_pan');
        expect(target.lift(1000)).toBe(false);
      }
    }
    const hold = () => new IndoorPointer(at(0, 0), 'hold', rotation, true);
    const locked = hold();
    expect(locked.move(at(6, 249)).lifted).toBe(false);
    expect(locked.move(at(6, 250)).lifted).toBe(true);
    expect(locked.lift(251)).toBe(false);
    expect(locked.move(at(9, 251)).started).toBe(true);
    locked.move(at(120, 275));
    expect(locked.claim).toBe('item_drag');
    for (const distance of [7, 9]) {
      const slipped = hold();
      slipped.move(at(distance, 249));
      expect(slipped.move(at(0, 251)).lifted).toBe(false);
      expect(slipped.claim).toBe('tap');
    }
    const equal = hold();
    equal.move(at(10, 250));
    expect(equal.claim).toBe('camera_pan');
    const late = hold();
    expect(late.move(at(10, 251)).lifted).toBe(true);
    expect(late.claim).toBe('item_drag');
    const foreign = hold();
    foreign.move(at(40, 15, 2));
    expect(foreign.claim).toBe('tap');
    const modal = new IndoorPointer(at(0, 0), 'backdrop', rotation, true);
    modal.move(at(120, 150));
    expect(modal.claim).toBe('menu');
  });

  it.each([120, 220, 221, 300])('60 Hz 同步重放 %i u 的每帧步态、路程与体力', (length) => {
    let time = 10000;
    const homeSession = new MoveSession(() => time);
    const shopSession = new MoveSession(() => time);
    const start = { x: 210, y: 410 };
    const home = new PlayerWalker(start, { grid, session: homeSession });
    const market = new PlayerWalker(start, { grid, session: shopSession });
    const goal = { x: start.x + length, y: start.y };
    let homeArrivals = 0;
    let marketArrivals = 0;
    home.moveTo(goal, { onArrive: () => { homeArrivals++; } });
    market.moveTo(goal, { onArrive: () => { marketArrivals++; } });
    expect(home.gait).toBe(market.gait);
    expect(home.jogging).toBe(length > 220);
    for (let index = 0; index < 600 && (home.walking || market.walking); index++) {
      time += 1000 / 60;
      home.tick(1000 / 60);
      market.tick(1000 / 60);
      expect(home.gait).toBe(market.gait);
      expect(home.motion.frameTravel?.screen).toBeCloseTo(market.motion.frameTravel?.screen ?? 0, 4);
      expect(home.pos.x).toBeCloseTo(market.pos.x, 4);
    }
    expect(homeSession.stamina(time)).toBeCloseTo(shopSession.stamina(time), 4);
    expect([homeArrivals, marketArrivals]).toEqual([1, 1]);
  });

  it('真实小屋和超市宿主的四向点地与牵手速度使用同一帧进度', () => {
    class SvgNode extends FakeSvgEl {
      append(...children: FakeSvgEl[]): void { for (const child of children) this.appendChild(child); }
    }
    vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout: () => 1, clearTimeout: () => undefined }));
    vi.stubGlobal('document', { documentElement: { dataset: {} }, createElementNS: (_ns: string, tag: string) => new SvgNode(tag) });
    const content = loadContent();
    const homeScope = new SceneScope();
    const marketScope = new SceneScope();
    const marketRuntime = new SceneRuntime({ sceneId: 'supermarket', sessionId: 'doc65-indoor', cameraBounds: MARKET_CAMERA_BOUNDS, scope: marketScope });
    const home = new RoomSimulation(homeScope, content.furniture, [], true, {
      onBubble: () => undefined, onBubblePop: () => undefined, onBallKick: () => undefined,
    });
    let cart = false;
    const policy: MarketGatePolicyProvider = {
      role: () => 'customer', hasCart: () => cart, hasValidExitPermit: () => false, hasUnpaidItems: () => false,
    };
    const market = new MarketSimulation({
      content, runtime: marketRuntime, gateProvider: policy, playerArt: { look: null }, pet: null,
      arrival: { point: { x: 300, y: 956 }, petPoint: { x: 120, y: 960 } },
    });
    const frame = 1000 / 60;
    const tick = (sim: MarketSimulation | RoomSimulation) => (sim as unknown as { tick(ms: number): void }).tick(frame);
    try {
      moveSession.reset();
      const offsets = [[38, 0], [-38, 0], [0, -38], [0, 38]] as const;
      for (const [index, [dx, dy]] of offsets.entries()) {
        const h = home.getPlayerPose();
        const m = market.getPlayerPose();
        home.groundTapTo({ x: h.x + dx, y: h.y + dy }, indoorGroundTap(pointer(200, 150), 'home', null, 1000 + index * 1000));
        market.groundTapTo({ x: m.x + dx, y: m.y + dy }, indoorGroundTap(pointer(200, 150), 'supermarket', null, 1000 + index * 1000));
        expect(market.isPlayerMoving(), JSON.stringify({ index, marketStart: m, dx, dy })).toBe(true);
        for (let step = 0; step < 45; step++) {
          tick(home);
          tick(market);
          const a = home.getPlayerPose();
          const b = market.getPlayerPose();
          expect(Math.hypot(a.x - h.x, a.y - h.y), JSON.stringify({ index, step, a, b, h, m })).toBeCloseTo(Math.hypot(b.x - m.x, b.y - m.y), 2);
        }
        const p = home.getPlayerPose();
        expect(Math.hypot(p.x - h.x, p.y - h.y)).toBeGreaterThan(20);
      }
      const hp = home.getPlayerPose();
      const mp = market.getPlayerPose();
      cart = true;
      home.startHandHold({ x: hp.x + 60, y: hp.y });
      market.startHandHold({ x: mp.x + 60, y: mp.y });
      for (let step = 0; step < 20; step++) {
        tick(home);
        tick(market);
        expect(home.getPlayerPose().x - hp.x).toBeCloseTo(market.getPlayerPose().x - mp.x, 2);
      }
      expect(market.moveAction).toBe('cart');
      expect(market.playerFootprint.radius).toBe(18);
      home.endHandHold();
      market.endHandHold();
      const end = market.getPlayerPose();
      tick(market);
      expect(market.getPlayerPose()).toEqual(end);
      const cartStand = MARKET_STATION_LAYOUT.cart_rack.stand;
      market.setPlayerPose(cartStand.x, cartStand.y, 'right');
      let arrived = false;
      expect(market.walkPlayerTo(MARKET_GATE_OPENINGS.gate_one_way_entry.after, { onArrive: () => { arrived = true; } })).toBe('walking');
      for (let step = 0; step < 900 && !arrived; step++) tick(market);
      expect(arrived, JSON.stringify(market.getPlayerPose())).toBe(true);
      expect(market.hasEnteredSalesFloor()).toBe(true);

      const clock = vi.spyOn(performance, 'now').mockReturnValue(10000);
      try {
        moveSession.reset();
        moveSession.beginRun(24000);
        moveSession.drain(10, 24000);
        moveSession.endRun(24000);
        const homeTarget = { x: hp.x - 45, y: hp.y };
        const marketTarget = { x: 720, y: 286 };
        for (const at of [24000, 24100]) {
          clock.mockReturnValue(at);
          home.groundTapTo(homeTarget, indoorGroundTap(pointer(200, 150), 'home', null, at));
          market.groundTapTo(marketTarget, indoorGroundTap(pointer(200, 150), 'supermarket', null, at));
        }
        tick(home);
        tick(market);
        expect(home.getPlayerWalkStatus().jogging).toBe(false);
        expect(market.playerGait).toBe('walk');
        expect(moveSession.stamina(24100)).toBe(0);
      } finally {
        clock.mockRestore();
      }
    } finally {
      marketRuntime.dispose();
      marketScope.dispose();
      homeScope.dispose();
      moveSession.reset();
      vi.unstubAllGlobals();
    }
  });

  it('牵手按帧限速，门禁扫掠拦截实际位置，不扣走不动时的路程', () => {
    const walker = new PlayerWalker({ x: 210, y: 410 }, { grid });
    const goal = { x: 510, y: 410 };
    const collision = {
      registry: new EntityGeometryRegistry(), mapId: 'test', footprint: PLAYER_FOOTPRINT, actorId: 'player',
      segmentAllowed: (_from: { x: number; y: number }, to: { x: number; y: number }) => to.x < 230,
    };
    expect(stepIndoorHandHold(walker.motion, goal, 1000 / 60, grid, collision)).toBeCloseTo(1.15, 3);
    for (let index = 0; index < 40; index++) stepIndoorHandHold(walker.motion, goal, 1000 / 60, grid, collision);
    expect(walker.pos.x).toBeLessThan(230);
    expect(walker.motion.frameTravel?.screen).toBe(0);
  });

});
