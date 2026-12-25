/**
 * 59 号超市工单顾客：她的日程正要过门回小镇时，新一单又借到了她（50–60 集成验收 2026-12-17 修）。
 *
 * 现象（真实浏览器，`supermarket.doc59.spec.ts`，测试服2）：收银员那单结算后，顾客（小枫哥哥）沿离场站点走出出口，租约结束、
 * 回到自己的日程——小镇面包师的日程此刻在镇里，于是她在出口淡出、准备经超市→小镇的门户回镇上；就在这段淡出里，新一张
 * 采购帮手单的顾客又是她，申请拿到一笔新租约、目标（m_entry_in，超市）设给了她。旧的 `setDestination` / `planFrom` 只看
 * `stage === 'hidden'`：人还在超市门口的淡出里，路按超市从出口规划了，可淡出结束的过门照旧把她送进小镇；到了小镇，
 * 路线还挂着一张超市的站点，`planLeg` 拿镇里的坐标在超市导航格里规划不出路（或走错图），她永远到不了排队位，
 * 工单一直停在「等待接待 0/2」。
 *
 * 修法：`setDestination` 拿到「就在当前这张地图」的新目标时，把进行中的淡出取消（跨图门户不再走完，也不隐去），原地淡回来
 * 直接走新目标；`planFrom` 遇到仍在进行、确实要过门的淡出（新目标在对面地图）时，按门户落点当作出发点展开路线。
 */
import { describe, expect, it } from 'vitest';
import { createActorMotion } from '../../../src/core/scene/movement/actorMovement';
import { setDestination, stepNpcActual, type ActualEnv, type NpcActual, type NpcDestination } from '../../../src/core/scene/actor/npcActual';
import { currentGateRevision } from '../../../src/core/scene/mapRegistry';
import { worldRoutePlanner, portalRoute, PORTAL_FADE_SEC } from '../../../src/core/scene/actor/npcRuntime';
import { MARKET_ANCHORS } from '../../../src/core/scene/supermarket/marketCatalog';
import { anchorPoint } from '../../../src/core/scene/navigation/worldAnchors';

const DT = 16;
const FADE_MS = PORTAL_FADE_SEC * 1000;
const env = (nowMs: number): ActualEnv => ({ nowMs, dtMs: DT, speed: 140, player: null });

function marketExit(): { x: number; y: number } {
  return { x: MARKET_ANCHORS.exitTarget.x, y: MARKET_ANCHORS.exitTarget.y };
}

function townPortalTarget(): { mapId: string; x: number; y: number } {
  const portal = portalRoute('supermarket', 'town')?.[0];
  expect(portal, '超市 → 小镇的门户登记在册').toBeTruthy();
  const target = anchorPoint(portal!.to.mapId, portal!.to.anchorId);
  expect(target, '门户落点存在').toBeTruthy();
  return { mapId: portal!.to.mapId, x: target!.x, y: target!.y };
}

/** 一位在超市出口刚走完离场、正淡出（准备经门户或隐去）的居民实际状态 */
function fadingAtExit(opts: { portal: boolean; alpha?: number }): NpcActual {
  const exit = marketExit();
  const alpha = opts.alpha ?? 0.2;
  return {
    npcId: 'ethan',
    mapId: 'supermarket',
    motion: createActorMotion(exit, 'up'),
    stage: 'fading_out',
    alpha,
    fadeLeftMs: alpha * FADE_MS,
    hiddenAt: null,
    portalTo: opts.portal ? { ...townPortalTarget(), facing: 'down' } : null,
    dest: null,
    route: [],
    activity: 'leave',
    seat: null,
    seatPos: null,
    sitK: 0,
    walking: false,
    stuck: null,
    retryAtMs: 0,
    gateRev: currentGateRevision(),
    arrived: false,
    waitingForDoor: false,
    arrivals: 0,
    lastTickMs: 0,
    steppedAtMs: null,
    stallMs: 0,
    stalledReplanned: false,
    collision: null,
    collisionSource: undefined,
  };
}

function stop(key: string, mapId: string, anchorId: string, facing: NpcDestination['facing'], then: NpcDestination['then'] = 'stay'): NpcDestination {
  const p = anchorPoint(mapId, anchorId);
  expect(p, `${mapId}:${anchorId} 锚点存在`).toBeTruthy();
  return { key, mapId, x: p!.x, y: p!.y, anchorId, facing, activity: 'leave', then };
}

/** 一帧一帧推进，直到 arrived 或超时；返回走过的帧数 */
function runUntilArrived(a: NpcActual, startNow = 0, maxMs = 90_000): number {
  let now = startNow;
  const frames = Math.ceil(maxMs / DT);
  for (let i = 0; i < frames; i++) {
    now += DT;
    stepNpcActual(a, env(now));
    if (a.arrived) return i + 1;
  }
  throw new Error(`没走到目标：mapId=${a.mapId} stage=${a.stage} pos=(${a.motion.x.toFixed(1)},${a.motion.y.toFixed(1)}) stuck=${a.stuck}`);
}

describe('59 号居民淡出过门途中被新租约叫回同图目标：取消过门、原地淡回来走过去', () => {
  it('正在出口淡出但新目标在同一侧：不进小镇，原地淡回来走到领取台', () => {
    const a = fadingAtExit({ portal: true });
    const entry = stop('lease:1:0', 'supermarket', 'm_pickup', 'up');
    setDestination(a, entry, env(0));

    expect(a.mapId, '仍在超市').toBe('supermarket');
    expect(a.stage, '淡出被取消，原地淡回来').toBe('fading_in');
    expect(a.portalTo, '不再走这次跨图门户').toBeNull();
    expect(a.stuck, '领取台在出口侧，直接走得到').toBeNull();
    expect(a.motion.path.length, '已经规划好去领取台的路').toBeGreaterThan(0);

    let now = 0;
    let sawTown = false;
    let frames = 0;
    for (let i = 0; i < Math.ceil(90_000 / DT); i++) {
      now += DT;
      stepNpcActual(a, env(now));
      frames = i + 1;
      if (a.mapId !== 'supermarket') sawTown = true;
      if (a.arrived) break;
    }
    expect(sawTown, '从没被送进别的地图').toBe(false);
    expect(a.arrived, `走到了领取台（${frames} 帧）`).toBe(true);
    expect(a.mapId).toBe('supermarket');
    expect(a.motion.x).toBeCloseTo(entry.x, 0);
    expect(a.motion.y).toBeCloseTo(entry.y, 0);
  });

  it('走到出口正要隐去（不是跨图门户）时新目标还在超市：不隐去，淡回来走过去', () => {
    const a = fadingAtExit({ portal: false });
    const cart = stop('lease:1:0', 'supermarket', 'm_cart_return', 'up');
    setDestination(a, cart, env(0));
    expect(a.stage).toBe('fading_in');
    expect(a.mapId).toBe('supermarket');
    expect(a.stuck).toBeNull();
    runUntilArrived(a);
    expect(a.mapId).toBe('supermarket');
    expect(a.motion.x).toBeCloseTo(cart.x, 0);
    expect(a.motion.y).toBeCloseTo(cart.y, 0);
  });

  it('新目标在门户对面（小镇）时：照旧走完门户，从对面落点再走去目标', () => {
    const a = fadingAtExit({ portal: true });
    const target = townPortalTarget();
    const theDoor = anchorPoint('town', 'door_supermarket_exit') ?? { x: target.x, y: target.y };
    const dest: NpcDestination = {
      key: 'town-goal', mapId: target.mapId, x: theDoor.x, y: theDoor.y, anchorId: 'door_supermarket_exit', facing: 'down', activity: 'leave', then: 'stay',
    };
    setDestination(a, dest, env(0));
    expect(a.stage, '新目标在对面：这次淡出照旧走完').toBe('fading_out');
    expect(a.portalTo, '门户去向保留').not.toBeNull();
    runUntilArrived(a);
    expect(a.mapId, '过门到了小镇').toBe(target.mapId);
    expect(a.motion.x).toBeCloseTo(dest.x, 0);
    expect(a.motion.y).toBeCloseTo(dest.y, 0);
  });

  it('已经隐去的人被叫去出口侧的还车点：从消失点淡入再实走', () => {
    const a = fadingAtExit({ portal: false });
    a.stage = 'hidden';
    a.alpha = 0;
    a.mapId = '';
    a.hiddenAt = { ...marketExit(), mapId: 'supermarket' };
    const entry = stop('lease:2:0', 'supermarket', 'm_cart_return', 'up');
    setDestination(a, entry, env(0));
    runUntilArrived(a);
    expect(a.mapId).toBe('supermarket');
    expect(a.motion.x).toBeCloseTo(entry.x, 0);
    expect(a.motion.y).toBeCloseTo(entry.y, 0);
  });
  it.each(['fading_out', 'hidden'] as const)('出口叫回入口时（%s），经过镇上两扇门并顺向重进', stage => {
    const a = fadingAtExit({ portal: stage === 'fading_out' });
    const dest = stop('lease:3:0', 'supermarket', 'm_entry_in', 'right');
    expect(worldRoutePlanner.plan('supermarket', marketExit(), dest, 'npc_pedestrian')).toBeNull();
    if (stage === 'hidden') {
      a.stage = 'hidden';
      a.alpha = 0;
      a.mapId = '';
      a.hiddenAt = { ...marketExit(), mapId: 'supermarket' };
    }
    setDestination(a, dest, env(0));
    const townSteps: Array<{ x: number; y: number }> = [];
    for (let now = DT; now <= 90_000 && !a.arrived; now += DT) {
      stepNpcActual(a, env(now));
      if (a.mapId === 'town') townSteps.push({ x: a.motion.x, y: a.motion.y });
    }
    expect(new Set(townSteps.map(pos => JSON.stringify(pos))).size).toBeGreaterThan(2);
    expect(a.stuck).toBeNull();
    expect(a.arrived).toBe(true);
    expect(a.mapId).toBe('supermarket');
    expect(a.motion.x).toBeCloseTo(dest.x, 0);
    expect(a.motion.y).toBeCloseTo(dest.y, 0);
  });

});
