/**
 * 图6 回归：超市宠物不再僵住。
 * 全部走真实 MarketSimulation（pet 非空）+ 公共 PetFollower / 门禁，验证：
 * - 顾客经单向闸 G1 进店，宠物跟随进店而不是永远等在粉色员工门旁；
 * - 员工经 gate_staff_entry 进店，宠物能经 G1 跟随进店（companionGatePermit 正确）；
 * - 主人进仓库时宠物在门外等待，主人出仓库后宠物立刻结束等待重新跟随；
 * - 主人经收银出口 G2 到餐饮/出口走廊，宠物跟过 G2 而不是卡在 staff_link 的等待点；
 * - waitTarget 显式返回 null 时不被 regionGate.petWaitAnchor 兜底劫持。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarketSimulation, petForceFollowAcrossGate, type MarketGatePolicyProvider } from '../../../src/activities/supermarket/marketSimulation';
import { SceneRuntime } from '../../../src/ui/scene/sceneRuntime';
import { SceneScope } from '../../../src/ui/scope';
import { MARKET_ANCHORS, MARKET_CAMERA_BOUNDS } from '../../../src/core/scene/supermarket/marketCatalog';
import { MARKET_GATE_OPENINGS, MARKET_RESTROOMS, MARKET_STATION_LAYOUT, marketEntryBarrierX, marketRoomsAt } from '../../../src/core/scene/supermarket/marketLayout';
import { PetFollower } from '../../../src/core/scene/movement/actorMovement';
import { build2DNavGrid } from '../../../src/core/home/roomNav';
import { worldClock } from '../../../src/core/scene/clock/worldClock';
import { freshSave, loadContent } from '../../helpers';
import { FakeSvgEl, parseFakeSvg } from '../../fakeSvg';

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

interface Ctx {
  sim: MarketSimulation;
  scope: SceneScope;
  runtime: SceneRuntime;
  role: { value: 'customer' | 'employee' };
  permit: { value: boolean };
}

const cleanups: Array<() => void> = [];
const simClocks = new Map<MarketSimulation, () => void>();
/** 固定种子 PRNG（mulberry32，同 doc57Collision）：宠物闲逛/动作选择可复现，消除未播种 Math.random 偶发红 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  simClocks.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeMarket(petKind: 'duck' | 'dog' = 'duck', bodyType: 'boy' | 'girl' = 'girl'): Ctx {
  // 模拟时钟与世界时钟同源：手动 tick(50) 时 worldClock.now()/performance.now() 同步走 50ms，
  // 避免场内 NPC/门洞按真实墙钟推进而测试主角按模拟时间推进导致两套时间漂移（与 marketStaffSummonReturn 同写法）。
  let nowMs = Date.UTC(2026, 11, 16, 2, 30, 0); // 2026-12-16 10:30 Asia/Shanghai（营业时段）
  vi.spyOn(worldClock, 'now').mockImplementation(() => nowMs);
  vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
  vi.spyOn(Math, 'random').mockImplementation(mulberry32(20261222));
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout: () => 1, clearTimeout: () => undefined, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
  vi.stubGlobal('document', {
    documentElement: { dataset: {} },
    createElementNS: (_ns: string, tag: string) => new FakeDocEl(tag),
  });
  const content = loadContent();
  const save = freshSave(content);
  const scope = new SceneScope();
  const runtime = new SceneRuntime({ sceneId: 'supermarket', sessionId: 'pet-market-test', scope, cameraBounds: MARKET_CAMERA_BOUNDS });
  const role = { value: 'customer' as 'customer' | 'employee' };
  const permit = { value: false };
  const gateProvider: MarketGatePolicyProvider = {
    role: () => role.value,
    hasCart: () => role.value === 'customer',
    pushingCart: () => role.value === 'customer',
    hasValidExitPermit: () => permit.value || role.value === 'employee',
    hasUnpaidItems: () => false,
  };
  const sim = new MarketSimulation({
    runtime,
    content,
    gateProvider,
    arrival: { point: { ...MARKET_ANCHORS.playerSpawn }, petPoint: { ...MARKET_ANCHORS.petSpawn }, facing: 'right' },
    playerArt: { look: { appearance: { ...save.profile.appearance, bodyType }, outfit: save.profile.outfit } },
    pet: { kind: petKind, accessory: save.pet.accessory, color: save.pet.color },
    random: seededRandom(6601),
    cb: {},
  });
  simClocks.set(sim, () => { nowMs += 50; });
  cleanups.push(() => { sim.dispose(); scope.dispose(); });
  return { sim, scope, runtime, role, permit };
}

function step(sim: MarketSimulation, ms: number, each?: () => void): void {
  const tick = (sim as unknown as { tick(ms: number): void }).tick.bind(sim);
  for (let t = 0; t < ms; t += 50) {
    simClocks.get(sim)?.();
    tick(50);
    each?.();
  }
}

function stepUntil(sim: MarketSimulation, predicate: () => boolean, maxMs: number): boolean {
  const tick = (sim as unknown as { tick(ms: number): void }).tick.bind(sim);
  for (let t = 0; t < maxMs; t += 50) {
    if (predicate()) return true;
    simClocks.get(sim)?.();
    tick(50);
  }
  return predicate();
}

function petMode(sim: MarketSimulation): string {
  return (sim as unknown as { pet: { mode: string } }).pet.mode;
}

/** 只把 trace 的失败帧布置成初始姿态；后续移动、门禁和开门全部走真实模拟。 */
function placePet(sim: MarketSimulation, x: number, y: number): void {
  (sim as unknown as { pet: { setPose(x: number, y: number): void } }).pet.setPose(x, y);
}

describe('超市宠物跟随与门外等待（真实 MarketSimulation）', () => {
  it('顾客经 G1 进店到蔬果区，宠物跟随进入卖场并靠近主人，不停在员工门等待点', () => {
    const { sim } = makeMarket('duck');
    sim.setPlayerPose(402, 284, 'right');
    sim.walkPlayerThroughDoor('gate_one_way_entry', 1);
    expect(stepUntil(sim, () => sim.getPlayerPose().x > MARKET_GATE_OPENINGS.gate_one_way_entry.after.x - 12, 10_000)).toBe(true);
    sim.walkPlayerTo({ x: 640, y: 450 });
    step(sim, 16_000);

    const pet = sim.getPetPose();
    const player = sim.getPlayerPose();
    expect(pet.x, `pet x should pass entry barrier (line ~458), got ${pet.x}`).toBeGreaterThan(marketEntryBarrierX(pet.y));
    expect(Math.hypot(pet.x - player.x, pet.y - player.y), `pet=${pet.x},${pet.y} player=${player.x},${player.y}`).toBeLessThan(150);
    // 在卖场里继续走远（约 280px），宠物也会继续跟上来并贴近主人（不会永远站桩）
    sim.walkPlayerTo({ x: 920, y: 430 });
    const from = { ...pet };
    step(sim, 10_000);
    const moved = Math.hypot(sim.getPetPose().x - from.x, sim.getPetPose().y - from.y);
    const afterPlayer = sim.getPlayerPose(), afterPet = sim.getPetPose();
    expect(moved, `pet barely moved (${moved}px), mode=${petMode(sim)}`).toBeGreaterThan(100);
    expect(Math.hypot(afterPet.x - afterPlayer.x, afterPet.y - afterPlayer.y), `pet=${afterPet.x},${afterPet.y} after=${afterPlayer.x},${afterPlayer.y}`).toBeLessThan(150);
  });

  it('员工经粉色员工门 gate_staff_entry 进店，宠物也能经 G1 跟进卖场', () => {
    const { sim, role } = makeMarket('dog');
    role.value = 'employee';
    sim.setPlayerPose(418, 450, 'right');
    sim.walkPlayerThroughDoor('gate_staff_entry', 1);
    expect(stepUntil(sim, () => sim.getPlayerPose().x > MARKET_GATE_OPENINGS.gate_staff_entry.linePos + 20, 10_000)).toBe(true);
    sim.walkPlayerTo({ x: 640, y: 476 });
    step(sim, 22_000);

    const pet = sim.getPetPose();
    const player = sim.getPlayerPose();
    expect(pet.x, `pet stuck at ${pet.x},${pet.y} mode=${petMode(sim)}`).toBeGreaterThan(marketEntryBarrierX(pet.y));
    expect(Math.hypot(pet.x - player.x, pet.y - player.y)).toBeLessThan(150);
  });

  it.each(['men', 'women'] as const)('穿过 %s 门后只在独立子图行走，宠物留在原门外，回程仍走同一扇门', gender => {
    const { sim, role } = makeMarket('duck', gender === 'men' ? 'boy' : 'girl');
    role.value = 'employee';
    const map = MARKET_RESTROOMS[`restroom_${gender}`];
    const wrong = gender === 'men' ? MARKET_RESTROOMS.restroom_women : MARKET_RESTROOMS.restroom_men;
    sim.setPlayerPose(map.gate.after.x, map.gate.after.y, 'up');
    step(sim, 15_000);
    sim.walkPlayerThroughDoor(wrong.gateId, -1);
    step(sim, 500);
    expect(marketRoomsAt(sim.getPlayerPose())).toBeNull();
    sim.walkPlayerThroughDoor(map.gateId, -1);
    expect(stepUntil(sim, () => marketRoomsAt(sim.getPlayerPose()) === map.room, 10_000)).toBe(true);
    expect(sim.getPlayerPose()).toMatchObject(map.inside);
    const { stand } = MARKET_STATION_LAYOUT[`restroom_sink_${gender}`];
    sim.walkPlayerTo(stand, { fixedStand: true });
    step(sim, 6_000);
    const player = sim.getPlayerPose();
    expect(Math.hypot(player.x - stand.x, player.y - stand.y)).toBeLessThanOrEqual(6);
    expect(marketRoomsAt(sim.getPetPose())).toBeNull();
    expect(sim.getPetPose().y).toBeGreaterThan(map.gate.linePos);
    sim.walkPlayerThroughDoor(map.gateId, 1);
    expect(stepUntil(sim, () => sim.getPlayerPose().y > map.gate.linePos && !sim.isPlayerMoving(), 10_000)).toBe(true);
    const outside = sim.getPlayerPose();
    expect(Math.hypot(outside.x - map.gate.after.x, outside.y - map.gate.after.y)).toBeLessThanOrEqual(6);
  });

  it('主人进仓库宠物在门外等；主人出仓库后宠物马上起来重新跟随', () => {
    const { sim, role } = makeMarket('duck');
    role.value = 'employee';
    // 主人和宠物都在仓库门外走廊（先给足跟随时间）
    sim.setPlayerPose(1532, 168, 'up');
    step(sim, 8_000);

    sim.walkPlayerThroughDoor('gate_warehouse', 1);
    stepUntil(sim, () => marketRoomsAt(sim.getPlayerPose()) === 'warehouse', 10_000);
    expect(marketRoomsAt(sim.getPlayerPose())).toBe('warehouse');
    sim.walkPlayerTo({ x: 1532, y: 40 });
    step(sim, 10_000);

    const waitingPet = sim.getPetPose();
    expect(marketRoomsAt(waitingPet), 'pet must stay outside warehouse').toBeNull();
    expect(waitingPet.y, `pet y=${waitingPet.y} should be outside north wall`).toBeGreaterThan(116);
    expect(Math.hypot(waitingPet.x - MARKET_GATE_OPENINGS.gate_warehouse.petWait.x, waitingPet.y - MARKET_GATE_OPENINGS.gate_warehouse.petWait.y)).toBeLessThan(60);

    // 主人走出仓库回到卖场：宠物不能继续赖在 wait_door
    sim.walkPlayerThroughDoor('gate_warehouse', 1);
    expect(stepUntil(sim, () => marketRoomsAt(sim.getPlayerPose()) === null, 10_000)).toBe(true);
    sim.walkPlayerTo({ x: 1480, y: 280 });
    step(sim, 8_000);
    expect(petMode(sim)).not.toBe('wait_door');
    const pet = sim.getPetPose(), player = sim.getPlayerPose();
    expect(Math.hypot(pet.x - player.x, pet.y - player.y)).toBeLessThan(130);
  });

  it('主人从 G2 收银出口去餐饮区，宠物跟过出口而不是卡在员工连廊等待点', () => {
    const { sim, permit } = makeMarket('dog');
    permit.value = true;
    // 先把宠物带到卖场东侧收银台前
    sim.setPlayerPose(1550, 360, 'right');
    step(sim, 12_000);
    sim.walkPlayerThroughDoor('gate_checkout_exit', 1);
    expect(stepUntil(sim, () => sim.getPlayerPose().x > MARKET_GATE_OPENINGS.gate_checkout_exit.linePos + 20, 10_000)).toBe(true);
    sim.walkPlayerTo({ x: 2040, y: 330 });
    step(sim, 22_000);

    const pet = sim.getPetPose(), player = sim.getPlayerPose();
    expect(pet.x, `pet stuck west of exit divider at ${pet.x},${pet.y} mode=${petMode(sim)}`).toBeGreaterThan(MARKET_GATE_OPENINGS.gate_checkout_exit.linePos);
    expect(Math.hypot(pet.x - player.x, pet.y - player.y), `pet=${pet.x},${pet.y} player=${player.x},${player.y}`).toBeLessThan(150);
  });
});

describe('宠物过购物闸时沿用门的防夹净空', () => {
  const stuckFrames = [
    { gate: 'gate_one_way_entry', owner: { x: 528.9, y: 284 }, pet: { x: 445.2, y: 280 }, permit: false },
    { gate: 'gate_checkout_exit', owner: { x: 1832, y: 442 }, pet: { x: 1787.9, y: 442 }, permit: true },
  ] as const;

  it('G1 / G2 在门线前 8 仍强跟随，越过斜门线与 16 半宽后才撤力', () => {
    const owner = { x: 528.9, y: 284 };
    const entryLine = marketEntryBarrierX(280);
    expect(petForceFollowAcrossGate(owner, { x: entryLine - 8, y: 280 }, 'gate_one_way_entry')).toBe(true);
    expect(petForceFollowAcrossGate(owner, { x: 448.2, y: 307 }, 'gate_one_way_entry')).toBe(true);
    expect(petForceFollowAcrossGate(owner, { x: entryLine + 16, y: 280 }, 'gate_one_way_entry')).toBe(true);
    expect(petForceFollowAcrossGate(owner, { x: entryLine + 16.01, y: 280 }, 'gate_one_way_entry')).toBe(false);
    expect(petForceFollowAcrossGate(owner, { x: entryLine + 15, y: 219 }, 'gate_one_way_entry')).toBe(false);
    expect(petForceFollowAcrossGate({ x: 402, y: 284 }, { x: entryLine - 8, y: 280 }, 'gate_one_way_entry')).toBe(false);

    const exit = MARKET_GATE_OPENINGS.gate_checkout_exit;
    const exitOwner = { x: exit.linePos + 40, y: 442 };
    expect(petForceFollowAcrossGate(exitOwner, { x: exit.linePos - 8, y: 442 }, 'gate_checkout_exit')).toBe(true);
    expect(petForceFollowAcrossGate(exitOwner, { x: exit.linePos + 16, y: 442 }, 'gate_checkout_exit')).toBe(true);
    expect(petForceFollowAcrossGate(exitOwner, { x: exit.linePos + 16.01, y: 442 }, 'gate_checkout_exit')).toBe(false);
    expect(petForceFollowAcrossGate(exitOwner, { x: exit.linePos + 15, y: exit.spanMin - 1 }, 'gate_checkout_exit')).toBe(false);
  });

  it.each(stuckFrames)('$gate：净空内暂停的宠物会继续跟随，离开后闸门能够关闭', ({ gate, owner, pet, permit }) => {
    const { sim, permit: exitPermit } = makeMarket('duck');
    exitPermit.value = permit;
    sim.setPlayerPose(owner.x, owner.y, 'right');
    const line = gate === 'gate_one_way_entry' ? marketEntryBarrierX(pet.y) : MARKET_GATE_OPENINGS[gate].linePos;
    // 先经真实感应开门，避免关闭的门扇先把测试布置的失败帧推出，改变本次要复现的 pause 条件。
    placePet(sim, line - 20, pet.y);
    step(sim, 400);
    expect(sim.doors.openness(gate), '授权宠物在门边时仍由真实门控制器开门').toBe(1);
    placePet(sim, pet.x, pet.y);
    expect(petForceFollowAcrossGate(owner, pet, gate)).toBe(true);

    step(sim, 50);
    expect(petMode(sim), '距离主人不足 84 时也必须从 pause 转为 catch_up').toBe('catch_up');

    expect(stepUntil(sim, () => !petForceFollowAcrossGate(sim.getPlayerPose(), sim.getPetPose(), gate), 5_000)).toBe(true);
    const cleared = sim.getPetPose();
    const clearedLine = gate === 'gate_one_way_entry' ? marketEntryBarrierX(cleared.y) : MARKET_GATE_OPENINGS[gate].linePos;
    expect(cleared.x).toBeGreaterThan(clearedLine + 16);
    // G2 刚跨过出口线时主人的车尾还占门，正常继续向前走，车尾离开后才允许关闭。
    if (gate === 'gate_checkout_exit') sim.walkPlayerTo({ x: 1990, y: owner.y });
    expect(stepUntil(sim, () => sim.doors.openness(gate) === 0, 5_000), '宠物离开防夹净空后门应完成延时关闭').toBe(true);
    expect(Math.hypot(cleared.x - owner.x, cleared.y - owner.y)).toBeLessThan(150);
  });

  it.each([
    { gate: 'gate_one_way_entry', owner: { x: 402, y: 284 }, pet: { x: 445.2, y: 280 } },
    { gate: 'gate_checkout_exit', owner: { x: 1736, y: 442 }, pet: { x: 1787.9, y: 442 } },
  ] as const)('$gate：强跟随不授予权限，无放行资格时闸门保持关闭', ({ gate, owner, pet }) => {
    const { sim } = makeMarket('duck');
    sim.setPlayerPose(owner.x, owner.y, 'right');
    placePet(sim, pet.x, pet.y);
    step(sim, 500);
    expect(sim.doors.openness(gate)).toBe(0);
  });
});

describe('公共 PetFollower waitTarget 语义', () => {
  it('宿主显式提供 waitTarget 且返回 null（无需等门）时，不被直线路径碰到的 petWaitAnchor 劫持成 wait_door', () => {
    const grid = build2DNavGrid({ originX: 0, originY: 0, cols: 60, rows: 40, cellSize: 10, defaultWalkable: true, blockedRects: [] });
    const waitSpot = { x: 300, y: 120 };
    const pet = new PetFollower({ x: 200, y: 100 }, {
      grid,
      species: 'dog',
      random: () => 0.5,
      gateCheck: (from, to) => (from.x < 250 && (to.at(-1)?.x ?? 0) > 250)
        ? { allowed: false, code: 'PET_WAIT_OUTSIDE', petWaitAnchor: waitSpot }
        : null,
      segmentAllowed: (from, to) => !((from.x < 250 && to.x > 250) || (from.x > 250 && to.x < 250)),
      waitTarget: () => null, // 当前宠物与主人在同一连通区，宿主明确判定不需要门等待
    });
    // 主人在 x=360（直线段跨过 x=250 的 block 线，但可用绕行路线）
    for (let i = 0; i < 60; i++) pet.tick(50, { x: 360, y: 180 }, 1);
    expect(pet.mode).not.toBe('wait_door');
  });
});
