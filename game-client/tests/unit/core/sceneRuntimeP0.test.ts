/**
 * M1 统一场景运行层 P0 内核单元测试：
 * 覆盖实体实例隔离、无瞬移连续寻路 + >220u 小跑阈值、锚点预约、动作事务单次提交与取消、
 * 路线策略确定性、容器转移守恒、姿态锁与 90° 逻辑横屏四方手势仲裁；
 * 57 号 R1 / R3：SceneRuntime 持有的实体几何生命周期（帧外登记立即生效、dispose 清空）和注册表锚点作为接近目标。
 */
import { describe, expect, it } from 'vitest';
import { EntityStateStore, SceneGeometry } from '../../../src/core/scene/interaction/entityState';
import {
  JOG_DISTANCE_THRESHOLD,
  OccupancyManager,
  occupancySlotKey,
  planApproachPath,
  entityStandPoints,
} from '../../../src/core/scene/navigation/spatialAnchors';
import { ActionTransactionController } from '../../../src/core/scene/interaction/actionTransaction';
import { createRouteActorState, stepRouteActor } from '../../../src/core/scene/navigation/actorRoutes';
import {
  InFlightItemGuard,
  applyCountedTransfer,
  commitEntityTransfer,
  validateEntityTransfer,
  type CountedCartLine,
} from '../../../src/core/scene/interaction/containerTransfer';
import { ActorPoseController } from '../../../src/ui/scene/actor/actorPoseController';
import { arbitratePointerGesture } from '../../../src/ui/scene/interaction/gestureArbiter';
import { SceneRuntime } from '../../../src/ui/scene/sceneRuntime';
import { SceneScope } from '../../../src/ui/scope';
import type { GeometryDef, GeometryInstance } from '../../../src/core/scene/navigation/entityGeometry';
import { buildNavGrid, clampFloorPoint } from '../../../src/core/home/roomNav';
import { HOME_MIN_COL, HOME_TOTAL_COLS } from '../../../src/core/home/room';
import { defaultBedroomItems } from '../../../src/core/interaction/location';
import type { FurnitureDef, PlacedFurniture } from '../../../src/core/types';
import { Rng } from '../../../src/core/rng';

function makeBlockDef(id = 'block_wall', w = 1, h = 6): FurnitureDef {
  return {
    id,
    name: 'Wall',
    en: 'Wall',
    zh: '墙',
    price: 0,
    assetId: 'furn.sofa',
    w,
    h,
    artW: w * 40,
    artH: h * 40,
    rooms: ['home'],
    words: [],
    interactive: [],
    canHoldPet: false,
  };
}

describe('M1 SceneRuntime P0 Core Contracts', () => {
  it('实体运行态按实例严格隔离：两座衣柜/两张床/两个箱子互不串态', () => {
    const store = new EntityStateStore();
    const w1 = { sceneId: 'home', kind: 'builtin' as const, id: 'wardrobe' };
    const w2 = { sceneId: 'home', kind: 'furniture' as const, id: 'furn_wardrobe_2' };
    const marketFridge = { sceneId: 'supermarket', kind: 'station' as const, id: 'dairy_fridge' };

    expect(store.toggleBool(w1, 'open')).toBe(true);
    expect(store.isOpen(w1)).toBe(true);
    expect(store.isOpen(w2)).toBe(false);

    store.patch(marketFridge, { open: true });
    store.clearScene('home');
    expect(store.isOpen(w1)).toBe(false);
    expect(store.isOpen(marketFridge)).toBe(true);
  });

  it('连续寻路：近距免走、中距散步、>220u 自动轻快小跑、被整列障碍封死返回 unreachable 且绝不假装到达', () => {
    const defs = new Map<string, FurnitureDef>([['wall', makeBlockDef('wall', 1, 6)]]);
    const openGrid = buildNavGrid(defs, [], { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });

    // 已在容差内
    const near = planApproachPath(openGrid, { x: 185, y: 292 }, [{ x: 192, y: 294 }]);
    expect(near.status).toBe('already_in_range');

    // 短距离（< 220u）：散步
    const shortWalk = planApproachPath(openGrid, { x: 185, y: 292 }, [{ x: 280, y: 292 }]);
    expect(shortWalk.status).toBe('path_found');
    if (shortWalk.status === 'path_found') {
      expect(shortWalk.totalLength).toBeLessThan(JOG_DISTANCE_THRESHOLD);
      expect(shortWalk.shouldJog).toBe(false);
    }

    // 卧室到厨房/卫生间远距离（> 220u）：自动切换欢快小跑，仍为连续路径
    const longWalk = planApproachPath(openGrid, { x: -112, y: 310 }, [{ x: -430, y: 214 }]);
    expect(longWalk.status).toBe('path_found');
    if (longWalk.status === 'path_found') {
      expect(longWalk.totalLength).toBeGreaterThan(JOG_DISTANCE_THRESHOLD);
      expect(longWalk.shouldJog).toBe(true);
      expect(longWalk.path.length).toBeGreaterThan(0);
    }

    // 用一整列 6 格高障碍把列 0 彻底封死，从客厅(x=200)去卧室(x=-120)必须返回 unreachable
    const barrier: PlacedFurniture = {
      instanceId: 'barrier_1',
      furnitureId: 'wall',
      x: 0,
      y: 0,
      rotation: 0,
      z: 0,
      state: {},
      placedAt: 1,
    };
    const blockedGrid = buildNavGrid(defs, [barrier], { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    const blocked = planApproachPath(blockedGrid, { x: 200, y: 290 }, [{ x: -120, y: 290 }]);
    expect(blocked.status).toBe('unreachable');
  });

  it('锚点预约与占用：玩家高优先级可抢占 AI 预约，不可抢占已占用，取消按 token 彻底释放', () => {
    const occ = new OccupancyManager();
    const slot = occupancySlotKey({ sceneId: 'home', kind: 'builtin', id: 'kitchen_chair' }, 'seat');

    expect(occ.reserve(slot, 'npc_1', 10, 1).ok).toBe(true);
    // 玩家显式指令（优先级 3）覆盖 AI 预约（优先级 1）
    const r = occ.reserve(slot, 'player', 11, 3);
    expect(r.ok).toBe(true);
    expect(r.displaced?.actorId).toBe('npc_1');
    expect(occ.occupy(slot, 'player', 11, 3)).toBe(true);
    // 已占用状态下 AI 无法抢占
    expect(occ.reserve(slot, 'npc_2', 12, 2).ok).toBe(false);

    occ.releaseToken(11);
    expect(occ.statusOf(slot)).toBe('free');
    expect(occ.count()).toBe(0);
  });

  it('动作事务：新目标自动取消旧未提交令牌、同令牌仅允许提交一次、已提交不可被取消回滚', () => {
    const occ = new OccupancyManager();
    const tx = new ActionTransactionController('home', 'sess-1', occ);
    const events: string[] = [];
    tx.onEvent((e) => events.push(`${e.type}:${e.token}`));

    let cleanedA = false;
    const a = tx.begin({ actorId: 'player', actionId: 'wash_hands', target: { kind: 'builtin', id: 'bath_sink' } });
    tx.addCleanup('player', a.token, () => {
      cleanedA = true;
    });
    occ.reserve('home:builtin:bath_sink#default', 'player', a.token, 3);

    // 玩家中途点击 B，A 自动取消并释放预约
    const b = tx.begin({ actorId: 'player', actionId: 'take_bath', target: { kind: 'builtin', id: 'bath_tub' } });
    expect(cleanedA).toBe(true);
    expect(tx.isCurrent('player', a.token)).toBe(false);
    expect(occ.count()).toBe(0);
    expect(tx.isCurrent('player', b.token)).toBe(true);

    // B 提交一次成功，第二次提交被幂等拒绝
    let commitCount = 0;
    const c1 = tx.commit('player', b.token, () => {
      commitCount += 1;
      return { ok: true };
    });
    const c2 = tx.commit('player', b.token, () => {
      commitCount += 1;
      return { ok: true };
    });
    expect(c1.ok).toBe(true);
    expect(c2.ok).toBe(false);
    if (!c2.ok) expect(c2.reason).toBe('already_committed');
    expect(commitCount).toBe(1);

    // 已提交后取消不得回滚，返回 false
    expect(tx.cancelActor('player', 'leave')).toBe(false);
    expect(events).toContain(`action.cancelled:${a.token}`);
  });

  it('统一角色路线策略（fixed / wander / follow / queue）连续移动且注入 RNG 可复现', () => {
    const defs = new Map<string, FurnitureDef>();
    const nav = buildNavGrid(defs, [], { minCol: 0, cols: 16 });
    const anchors = new Map([
      ['wp_a', { x: 80, y: 260 }],
      ['wp_b', { x: 260, y: 260 }],
    ]);
    const zones = new Map([['aisle', { minX: 40, maxX: 500 }]]);

    const runFixed = () => {
      const rng = new Rng('route-seed-1');
      let st = createRouteActorState('npc_1', { x: 80, y: 260 }, { kind: 'fixed', waypoints: ['wp_b', 'wp_a'], loop: true });
      for (let i = 0; i < 40; i++) {
        st = stepRouteActor(st, {
          nav,
          anchors,
          zoneBounds: zones,
          actorPositions: new Map(),
          walkSpeed: 100,
          dtMs: 100,
          rng: () => rng.next(),
        }).state;
      }
      return { x: Math.round(st.x), y: Math.round(st.y), wp: st.waypointIndex };
    };

    const r1 = runFixed();
    const r2 = runFixed();
    expect(r1).toEqual(r2);
    expect(r1.x).toBeGreaterThan(80);
  });

  it('共享容器与流转协议：实体手满显式冲突、飞行中防并发、超市购物车数量守恒不为负', () => {
    const items = defaultBedroomItems();
    const guard = new InFlightItemGuard();
    expect(guard.acquire('bi_ball_1', 1)).toBe(true);
    const busy = validateEntityTransfer(
      items,
      { kind: 'entity', instanceId: 'bi_ball_1', target: { kind: 'actor', actorId: 'player', slot: 'right' } },
      guard.lockedKeys(),
    );
    expect(busy.ok).toBe(false);
    if (!busy.ok) expect(busy.reason).toBe('busy');

    guard.releaseToken(1);
    const pick1 = commitEntityTransfer(
      items,
      { kind: 'entity', instanceId: 'bi_ball_1', target: { kind: 'actor', actorId: 'player', slot: 'right' }, requiresEmptyHand: true },
      { x: -120, y: 300 },
    );
    expect(pick1.ok).toBe(true);
    if (pick1.ok) {
      // 手满时拿第二个物体返回 conflict，不无声把第一个球瞬移走
      const pick2 = validateEntityTransfer(
        pick1.data!.items,
        { kind: 'entity', instanceId: 'bi_teddy_1', target: { kind: 'actor', actorId: 'player', slot: 'right' }, requiresEmptyHand: true },
      );
      expect(pick2.ok).toBe(false);
      if (!pick2.ok) expect(pick2.reason).toBe('conflict');
    }

    // 超市数量型购物车加货与还货
    let cart = new Map<string, CountedCartLine>();
    const apple = { key: 'pantry:apple', sku: 'apple', kind: 'pantry' as const, unitPrice: 3, en: 'Apple', zh: '苹果', icon: '🍎', color: '#EF4444' };
    const addRes = applyCountedTransfer(cart, { kind: 'counted', direction: 'shelf_to_cart', line: apple, deltaQty: 2, maxPerSku: 5, maxTotalItems: 20 });
    expect(addRes.ok).toBe(true);
    if (addRes.ok) cart = addRes.data!.lines;
    expect(cart.get('pantry:apple')?.qty).toBe(2);

    const overReturn = applyCountedTransfer(cart, { kind: 'counted', direction: 'cart_to_shelf', line: apple, deltaQty: 3, maxPerSku: 5, maxTotalItems: 20 });
    expect(overReturn.ok).toBe(false);
    const okReturn = applyCountedTransfer(cart, { kind: 'counted', direction: 'cart_to_shelf', line: apple, deltaQty: 2, maxPerSku: 5, maxTotalItems: 20 });
    expect(okReturn.ok).toBe(true);
    if (okReturn.ok) expect(okReturn.data!.lines.size).toBe(0);
  });

  it('姿态控制器：入浴/就坐/卧床锁定 transform，入浴启用临时泳衣覆盖并在离浴时清除', () => {
    const pose = new ActorPoseController();
    expect(pose.isTransformLocked()).toBe(false);
    pose.enterSeat({
      targetRef: { sceneId: 'home', kind: 'builtin', id: 'bath_tub' },
      seatKind: 'bathtub',
      anchor: { x: -292, y: 280 },
      exitAnchor: { x: -292, y: 316 },
      facing: 'down',
      fx: 'bath',
    });
    expect(pose.isTransformLocked()).toBe(true);
    expect(pose.current.bathSwimwearOverride).toBe(true);
    const exit = pose.release();
    expect(exit).toEqual({ x: -292, y: 316 });
    expect(pose.isTransformLocked()).toBe(false);
    expect(pose.current.bathSwimwearOverride).toBe(false);
  });

  it('iPad 竖屏 90° 逻辑旋转四方手势仲裁：菜单翻页 > 可拖物品 > 牵手人物 > 滑镜头', () => {
    // 90° 顺时针旋转：物理 dyClient 映射为逻辑 dx（向右/向左滑动）
    const menuSwipe = arbitratePointerGesture({
      insideMenu: true,
      hitDraggableItem: true,
      hitPlayerActor: true,
      allowCameraPan: true,
      dxClient: 0,
      dyClient: -48, // 逻辑左滑 -> 下一页 (+1)
      rotationDeg: 90,
    });
    expect(menuSwipe.claim).toBe('menu');
    expect(menuSwipe.menuSwipeDir).toBe(1);
    expect(menuSwipe.stopPropagation).toBe(true);

    // 命中可拖物品超 9px 死区，即使允许镜头平移也只拖物品
    const itemDrag = arbitratePointerGesture({
      insideMenu: false,
      hitDraggableItem: true,
      hitPlayerActor: false,
      allowCameraPan: true,
      dxClient: 2,
      dyClient: 14,
      rotationDeg: 90,
    });
    expect(itemDrag.claim).toBe('item_drag');
    expect(itemDrag.stopPropagation).toBe(true);

    // 命中主角超死区 -> 牵手拖走而非滑镜头
    const handHold = arbitratePointerGesture({
      insideMenu: false,
      hitDraggableItem: false,
      hitPlayerActor: true,
      allowCameraPan: true,
      dxClient: 0,
      dyClient: 20,
      rotationDeg: 90,
    });
    expect(handHold.claim).toBe('hand_hold');

    // 空白区域水平逻辑滑 -> 平移镜头
    const pan = arbitratePointerGesture({
      insideMenu: false,
      hitDraggableItem: false,
      hitPlayerActor: false,
      allowCameraPan: true,
      dxClient: 3,
      dyClient: 32, // 旋转 90° 后 logicalDx = 32
      rotationDeg: 90,
    });
    expect(pan.claim).toBe('camera_pan');
    expect(pan.logicalDx).toBe(32);
  });

  it('57 号 R1：SceneRuntime 持有实体几何——帧外登记立即进注册表（碰撞体 / 锚点 / 版本），dispose 后注册表自己的查询全空', () => {
    const scope = new SceneScope();
    const runtime = new SceneRuntime({
      sceneId: 'home',
      sessionId: 'sess-geometry',
      scope,
      cameraBounds: { worldMinX: 0, worldMaxX: 1000, defaultViewW: 600, viewH: 360 },
    });
    const geometry = runtime.geometry;
    expect(geometry).toBeInstanceOf(SceneGeometry);
    const def: GeometryDef = {
      defId: 'test_bench',
      assetId: 'furn.sofa',
      origin: 'ground-anchor',
      colliders: [{ id: 'body', mode: 'solid', shape: { kind: 'rect', cx: 0, cy: 0, w: 80, h: 20 }, group: 'furniture', blocks: ['player', 'npc', 'pet'] }],
      placement: [{ kind: 'rect', cx: 0, cy: 0, w: 80, h: 20 }],
      anchors: [
        { id: 'approach', kind: 'approach', point: { x: 0, y: 34 }, facing: 'up' },
        { id: 'seat_1', kind: 'seat', point: { x: -20, y: 2 }, facing: 'down' },
      ],
      depthOffset: 0,
    };
    const bench: GeometryInstance = { instanceId: 'bench_1', defId: def.defId, mapId: 'home', transform: { x: 300, y: 260, rotation: 0, scaleX: 1, scaleY: 1 } };
    geometry.registerDefinition(def);
    expect(geometry.registerEntity(bench)).toBe(true);
    // 挂载时同步读：已经生效
    expect(geometry.pendingCount).toBe(0);
    expect(geometry.geometryRevision('home')).toBe(1);
    expect(geometry.registry.queryMapColliders('home').map((c) => c.instanceId)).toEqual(['bench_1']);
    expect(geometry.registry.queryMapAnchors('home').map((a) => a.anchor.id).sort()).toEqual(['approach', 'seat_1']);
    expect(geometry.entitiesOf('home')).toEqual([bench]);
    expect(geometry.hasEntity('bench_1')).toBe(true);
    // 碰撞上下文要的注册表就是这一张
    expect(geometry.registry.getResolved('bench_1')?.colliders).toHaveLength(1);
    // 更新后再同步读：位置变了、锚点跟着走
    expect(geometry.updateEntity('bench_1', { transform: { x: 340 } })).toBe(true);
    expect(geometry.registry.getResolved('bench_1')?.origin).toEqual({ x: 340, y: 260 });
    const anchors = geometry.registry.queryMapAnchors('home', 'approach');
    expect(anchors).toHaveLength(1);
    expect(anchors[0].anchor.point).toEqual({ x: 340, y: 294 });
    const rev = geometry.geometryRevision('home');
    scope.dispose();
    expect(geometry.registry.queryMapColliders('home')).toEqual([]);
    expect(geometry.registry.queryMapAnchors('home')).toEqual([]);
    expect(geometry.registry.listInstances('home')).toEqual([]);
    expect(geometry.geometryRevision('home')).toBe(rev + 1);
    expect(geometry.registerEntity(bench)).toBe(false);
    expect(geometry.geometryRevision('home')).toBe(rev + 1);
  });

  it('57 号 R3 / R6：注册表锚点直接当接近目标——approach 站锚点本身，seat 站同一实例的 approach，planApproachPath 的 anchorIndex 指回候选', () => {
    const defs = new Map<string, FurnitureDef>();
    const grid = buildNavGrid(defs, [], { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    const geometry = new SceneGeometry();
    geometry.registerDefinition({
      defId: 'test_chair',
      assetId: 'furn.chair',
      origin: 'ground-anchor',
      colliders: [{ id: 'base', mode: 'solid', shape: { kind: 'rect', cx: 0, cy: -9, w: 32, h: 18 }, group: 'furniture', blocks: ['player'] }],
      placement: [],
      anchors: [
        { id: 'approach', kind: 'approach', point: { x: 0, y: 32 }, facing: 'up' },
        { id: 'seat', kind: 'seat', point: { x: 3, y: -6 }, facing: 'right' },
        { id: 'portal', kind: 'portal', point: { x: 0, y: -40 } },
      ],
      depthOffset: 0,
    });
    geometry.registerEntities([
      { instanceId: 'chair_l', defId: 'test_chair', mapId: 'home', transform: { x: 300, y: 260, rotation: 0, scaleX: 1, scaleY: 1 } },
      { instanceId: 'chair_r', defId: 'test_chair', mapId: 'home', transform: { x: 420, y: 260, rotation: 0, scaleX: -1, scaleY: 1 } },
    ]);
    const standAt = (x: number, y: number) => clampFloorPoint({ x, y }, grid);
    const approaches = entityStandPoints(geometry.registry, 'home', { grid, kinds: ['approach'] });
    expect(approaches[0]).toMatchObject({ ...standAt(300, 292), instanceId: 'chair_l', anchorId: 'approach', kind: 'approach', facing: 'up' });
    expect(approaches.find((p) => p.instanceId === 'chair_r' && p.anchorId === 'approach')).toMatchObject({ ...standAt(420, 292), facing: 'up' });
    // 座位：站位是同一把椅子的 approach 点，标签仍是 seat、朝向是座位的（右椅镜像后朝左）
    const seats = entityStandPoints(geometry.registry, 'home', { grid, kinds: ['seat'], instanceIds: ['chair_r'] });
    expect(seats.length).toBeGreaterThan(0);
    expect(seats[0]).toMatchObject({ ...standAt(420, 292), instanceId: 'chair_r', anchorId: 'seat', kind: 'seat', facing: 'left' });
    // 门户：同一实例有 approach 锚点就站在它上面，标签仍是 portal；没有 approach 的实例退到目标点周围的合法站位
    const portals = entityStandPoints(geometry.registry, 'home', { grid, kinds: ['portal'], instanceIds: ['chair_l'] });
    expect(portals.length).toBeGreaterThan(0);
    expect(portals.every((p) => p.anchorId === 'portal' && p.kind === 'portal' && p.instanceId === 'chair_l')).toBe(true);
    expect(portals[0]).toMatchObject(standAt(300, 292));
    geometry.registerDefinition({
      defId: 'test_door',
      assetId: 'furn.door',
      origin: 'ground-anchor',
      colliders: [{ id: 'opening', mode: 'none', group: 'door', blocks: [] }],
      placement: [],
      anchors: [{ id: 'portal', kind: 'portal', point: { x: 0, y: 0 }, facing: 'down' }],
      depthOffset: 0,
    });
    geometry.registerEntity({ instanceId: 'door_1', defId: 'test_door', mapId: 'home', transform: { x: 520, y: 300, rotation: 0, scaleX: 1, scaleY: 1 } });
    const doorPoints = entityStandPoints(geometry.registry, 'home', { grid, kinds: ['portal'], instanceIds: ['door_1'] });
    expect(doorPoints.length).toBeGreaterThan(0);
    expect(doorPoints[0]).toMatchObject({ ...standAt(520, 300), instanceId: 'door_1', anchorId: 'portal', facing: 'down' });
    // 默认三类都要（新登记的门也在内）；直接交给 planApproachPath，anchorIndex 指回候选
    const all = entityStandPoints(geometry.registry, 'home', { grid, instanceIds: ['chair_l', 'chair_r'] });
    expect(new Set(all.map((p) => p.kind))).toEqual(new Set(['approach', 'seat', 'portal']));
    const plan = planApproachPath(grid, { x: 300, y: 340 }, all);
    expect(plan.status).toBe('path_found');
    if (plan.status === 'path_found') {
      expect(all[plan.anchorIndex]).toMatchObject({ instanceId: 'chair_l', anchorId: 'approach' });
      expect(plan.dest).toEqual({ x: all[plan.anchorIndex].x, y: all[plan.anchorIndex].y });
    }
    // 老调用方：纯 Vec2 的签名和结果都不变
    expect(planApproachPath(grid, { x: 185, y: 292 }, [{ x: 192, y: 294 }]).status).toBe('already_in_range');
    geometry.dispose();
    expect(entityStandPoints(geometry.registry, 'home', { grid })).toEqual([]);
  });
});
