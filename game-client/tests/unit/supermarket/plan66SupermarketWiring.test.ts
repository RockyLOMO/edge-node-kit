/**
 * 66 号 bug 修复 Layer 3：场景接线与跨场景公共底层真实调用方回归。
 *
 * 钉住的不只是源码名字，还有公共底层在小镇 / 银行真实几何与导航格上的「坐下 → 落座 → 起身回到合法站位」闭环，
 * 以及地面推车平滑滚动（无抛物线抬升、smoothstep 缓动）与公共能力 >=2 真实调用方（开发手册 §2.2）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync, Visitor, type ESTree } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isPixelWalkable, type NavGrid } from '../../../src/core/home/roomNav';
import { registryFromManifest } from '../../../src/core/scene/entityAudit';
import { BANK_MAP_ID, bankEntityBuild, bankBenchSolidRects, buildBankEntityNav } from '../../../src/core/scene/bank/bankSceneDef';
import { TOWN_MAP_ID, townEntityBuild, buildTownNavGrid } from '../../../src/core/scene/town/townSceneDef';
import { townProps } from '../../../src/core/scene/town/townProps';
import { ActionTransactionController } from '../../../src/core/scene/interaction/actionTransaction';
import { OccupancyManager, occupancySlotKey } from '../../../src/core/scene/navigation/spatialAnchors';
import { InteractionLifecycle, type InteractionWalkRequest } from '../../../src/core/interaction/lifecycle';
import { SeatSessionController, type SeatSpec } from '../../../src/core/interaction/seats';
import { ItemMotionController } from '../../../src/ui/scene/interaction/itemMotionController';
import { InFlightItemGuard } from '../../../src/core/scene/interaction/containerTransfer';
import { SceneScope } from '../../../src/ui/scope';
import type { SceneEffectClock } from '../../../src/ui/motion/workbenchMotion';

const GAME_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const source = (rel: string) => readFileSync(join(GAME_ROOT, rel), 'utf8');

function productionImport(path: string, modulePath: string, exported: string) {
  const { program, errors } = parseSync(path, source(path));
  expect(errors, path).toEqual([]);
  for (const node of program.body) {
    if (node.type !== 'ImportDeclaration' || node.source.value !== modulePath || node.importKind === 'type') continue;
    for (const spec of node.specifiers) {
      if (spec.type === 'ImportSpecifier' && spec.importKind !== 'type' &&
          (spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value) === exported) {
        return { program, imported: spec.local.name };
      }
    }
  }
  throw new Error(`${path} must import ${exported} from ${modulePath}`);
}

describe('座椅公共底层跨场景复用（开发手册 §2.2：>=2 真实调用方）', () => {
  it.each(['supermarket', 'town', 'bank'])('%s 场景创建共用控制器并调用 sit', (scene) => {
    const path = `src/scenes/${scene}/${scene}.ts`;
    const { program, imported } = productionImport(path, '../../core/interaction/seats', 'SeatSessionController');
    const instances = new Set<string>();
    const seated = new Set<string>();
    const track = (target: ESTree.Node, value: ESTree.Expression | null) => {
      if (target.type === 'Identifier' && value?.type === 'NewExpression' &&
          value.callee.type === 'Identifier' && value.callee.name === imported) instances.add(target.name);
    };
    new Visitor({
      AssignmentExpression: ({ operator, left, right }) => { if (operator === '=') track(left, right); },
      VariableDeclarator: ({ id, init }) => track(id, init),
      CallExpression: ({ callee }) => {
        if (callee.type === 'MemberExpression' && callee.object.type === 'Identifier' &&
            callee.property.type === 'Identifier' && !callee.computed && callee.property.name === 'sit') seated.add(callee.object.name);
      },
    }).visit(program);
    expect([...instances].some((name) => seated.has(name))).toBe(true);
  });

  it.each([
    ['src/renderers/supermarket/marketInterior.ts', './floorDecal'],
    ['src/renderers/fixtures/marketFixtures.ts', '../supermarket/floorDecal'],
  ])('%s 调用共用地面贴纸渲染器', (path, modulePath) => {
    const { program, imported } = productionImport(path, modulePath, 'renderFloorDecal');
    let called = false;
    new Visitor({
      CallExpression: ({ callee }) => { if (callee.type === 'Identifier' && callee.name === imported) called = true; },
    }).visit(program);
    expect(called).toBe(true);
  });

  it('银行真实长椅：坐下落在 seat 锚点、占座 token 生效；起身放回可走且不在长椅碰撞体内的站位并释放 token', () => {
    const manifest = bankEntityBuild();
    const registry = registryFromManifest(manifest);
    const grid = buildBankEntityNav(registry).inflated;
    const occupancy = new OccupancyManager();
    const actions = new ActionTransactionController(BANK_MAP_ID, 'sess-seat-bank', occupancy);
    let lastWalk: InteractionWalkRequest | null = null;
    const interaction = new InteractionLifecycle({
      actions,
      occupancy,
      walk: (req) => { lastWalk = req; return 'walking'; },
    });
    const state = { pos: { x: 695, y: 320 }, seated: false, x: 0, y: 0, facing: 'down' as string };
    const seats = new SeatSessionController({
      actorId: 'player',
      interaction,
      occupancy,
      geometry: registry,
      mapId: BANK_MAP_ID,
      grid: () => grid,
      actor: {
        get pos() { return state.pos; },
        applySeated: (s) => { state.seated = true; state.pos = { x: s.x, y: s.y }; state.x = s.x; state.y = s.y; state.facing = s.facing; },
        applyStanding: (exit, facing) => { state.seated = false; state.pos = { x: exit.x, y: exit.y }; state.x = exit.x; state.y = exit.y; state.facing = facing; },
      },
    });
    const spec: SeatSpec = {
      id: 'bank-bench-1',
      instanceId: 'bank:bench_1',
      owner: { sceneId: 'bank', kind: 'station', id: 'bank:bench_1' },
      noun: { en: 'Waiting Bench', zh: '等候长椅' },
    };
    expect(seats.sit(spec)).toBe(true);
    expect(lastWalk).not.toBeNull();
    expect(seats.isSeated).toBe(false);
    lastWalk!.onArrive();
    expect(state.seated).toBe(true);
    expect(seats.active).not.toBeNull();
    const slotKey = occupancySlotKey(spec.owner, seats.active!.anchorId);
    expect(occupancy.statusOf(slotKey)).toBe('occupied');

    // 第二个角色不能坐同一个座位
    const before = seats.active!.anchorId;
    seats.standUp();
    expect(state.seated).toBe(false);
    expect(occupancy.statusOf(slotKey)).toBe('free');
    // 起身位置必须是网格可走的接近站位，且不落在任何长椅 solid 碰撞体里
    expect(isPixelWalkable(grid, state.pos.x, state.pos.y)).toBe(true);
    for (const rect of bankBenchSolidRects()) {
      const inside = state.pos.x >= rect.x && state.pos.x <= rect.x + rect.width && state.pos.y >= rect.y && state.pos.y <= rect.y + rect.height;
      expect(inside, `stand-up inside bench solid ${JSON.stringify(rect)}`).toBe(false);
    }
    expect(before).toBe('seat_1');
    seats.dispose();
  });

  it('小镇真实长椅：NPC 占座过滤 + 落座/起身闭环，起身点走网格可走且不在长椅 solid 内', () => {
    const manifest = townEntityBuild();
    const registry = registryFromManifest(manifest);
    const grid: NavGrid = buildTownNavGrid(registry);
    const occupancy = new OccupancyManager();
    const actions = new ActionTransactionController(TOWN_MAP_ID, 'sess-seat-town', occupancy);
    let lastWalk: InteractionWalkRequest | null = null;
    const interaction = new InteractionLifecycle({ actions, occupancy, walk: (req) => { lastWalk = req; return 'walking'; } });
    const bench = townProps().all.find(p => p.kind === 'town.bench' && p.solid)!;
    const instanceId = `town:prop_${bench.id}`;
    const state = { pos: { x: bench.x, y: bench.y + 40 }, seated: false, facing: 'down' as string };
    const npcTakenAnchor: string[] = [];
    const seats = new SeatSessionController({
      actorId: 'player',
      interaction,
      occupancy,
      geometry: registry,
      mapId: TOWN_MAP_ID,
      grid: () => grid,
      isSeatTakenByOther: (_spec, anchorId) => npcTakenAnchor.includes(anchorId),
      actor: {
        get pos() { return state.pos; },
        applySeated: (s) => { state.seated = true; state.pos = { x: s.x, y: s.y }; state.facing = s.facing; },
        applyStanding: (exit, facing) => { state.seated = false; state.pos = { x: exit.x, y: exit.y }; state.facing = facing; },
      },
    });
    npcTakenAnchor.push('seat_1');
    const spec: SeatSpec = {
      id: `town-${bench.id}`,
      instanceId,
      owner: { sceneId: 'town', kind: 'station', id: instanceId },
      noun: { en: 'Bench', zh: '长椅' },
      voiceDefId: 'garden-bench',
    };
    expect(seats.sit(spec)).toBe(true);
    lastWalk!.onArrive();
    expect(state.seated).toBe(true);
    expect(seats.active!.anchorId).not.toBe('seat_1');
    seats.standUp();
    expect(state.seated).toBe(false);
    expect(isPixelWalkable(grid, state.pos.x, state.pos.y)).toBe(true);
    if (bench.solid) {
      const r = { x: bench.x + bench.solid.x, y: bench.y + bench.solid.y, w: bench.solid.w, h: bench.solid.h };
      const inside = state.pos.x >= r.x && state.pos.x <= r.x + r.w && state.pos.y >= r.y && state.pos.y <= r.y + r.h;
      expect(inside).toBe(false);
    }
    seats.dispose();
  });

});

describe('地面推车滚动 motionStyle: roll（不弹跳、smoothstep 平滑起步停稳）', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  interface FakeNode {
    innerHTML: string;
    parentNode: FakeNode | null;
    children: FakeNode[];
    attrs: Map<string, string>;
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
    hasAttribute(k: string): boolean;
    removeAttribute(k: string): void;
    appendChild(child: FakeNode): FakeNode;
    remove(): void;
  }

  function fakeSvgNode(): FakeNode {
    const attrs = new Map<string, string>();
    const node: FakeNode = {
      innerHTML: '',
      parentNode: null,
      children: [],
      attrs,
      setAttribute(k, v) { attrs.set(k, v); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) { attrs.delete(k); },
      appendChild(child) {
        if (child.parentNode) child.parentNode.children = child.parentNode.children.filter(c => c !== child);
        child.parentNode = node;
        node.children.push(child);
        return child;
      },
      remove() {
        if (node.parentNode) node.parentNode.children = node.parentNode.children.filter(c => c !== node);
        node.parentNode = null;
      },
    };
    return node;
  }

  function runTrajectory(motionStyle?: 'roll'): { xs: number[]; ys: number[]; scales: number[]; completed: number } {
    vi.stubGlobal('document', { documentElement: { dataset: {} }, createElementNS: () => fakeSvgNode() });
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    let tickFn: ((dt: number) => void) | null = null;
    let commitFn: (() => void) | null = null;
    const clock: SceneEffectClock = {
      onTick: (fn) => { tickFn = fn; return () => { tickFn = null; }; },
      onCommit: (fn) => { commitFn = fn as () => void; return () => { commitFn = null; }; },
    };
    const scope = new SceneScope();
    const fxLayer = fakeSvgNode();
    const motion = new ItemMotionController(scope, new InFlightItemGuard(), clock);
    motion.attachFxLayer(fxLayer as unknown as SVGGElement);
    let completed = 0;
    motion.play({
      itemKey: 'cart:roll',
      token: 1,
      from: { x: 0, y: 100 },
      to: { x: 120, y: 100 },
      durationMs: 500,
      arcHeight: 50,
      ...(motionStyle ? { motionStyle } : {}),
      artworkSvg: '<g/>',
      onComplete: () => { completed += 1; },
    });
    const xs: number[] = [];
    const ys: number[] = [];
    const scales: number[] = [];
    for (let t = 0; t < 500; t += 25) {
      if (t > 0) tickFn!(25);
      commitFn!();
      const p = fxLayer.children[0];
      if (p) {
        const m = p.getAttribute('transform')!.match(/translate\(([-\d.]+) ([-\d.]+)\) scale\(([-\d.]+)\)/)!;
        xs.push(Number(m[1]));
        ys.push(Number(m[2]));
        scales.push(Number(m[3]));
      }
    }
    // 到达前最后一帧已非常接近终点，再推进满 500ms：代理移除并回调 onComplete
    expect(completed).toBe(0);
    tickFn!(25);
    commitFn!();
    scope.dispose();
    return { xs, ys, scales, completed };
  }

  it('roll 轨迹不抛物线抬升、不缩放，起止平缓且平滑抵达终点', () => {
    const r = runTrajectory('roll');
    expect(r.ys.length).toBeGreaterThanOrEqual(19);
    for (const y of r.ys) expect(y).toBeCloseTo(100, 1);
    for (const s of r.scales) expect(s).toBe(1);
    // 第 25% 时间点（索引 5 = 125ms）：smoothstep 位移 < 25%，而默认三次 ease-out 位移 > 25%
    expect(r.xs[5]!).toBeLessThan(30);
    expect(r.xs[5]!).toBeGreaterThan(0);
    // 单调前进，末帧紧贴终点（to.x = 120）
    for (let i = 1; i < r.xs.length; i++) expect(r.xs[i]!).toBeGreaterThanOrEqual(r.xs[i - 1]!);
    expect(r.xs.at(-1)).toBeGreaterThan(118);
    expect(r.completed).toBe(1);
  });

  it('默认抛掷轨迹仍保留 arcHeight 抬升（现有反馈语义不回退）', () => {
    const r = runTrajectory();
    expect(Math.min(...r.ys)).toBeLessThan(95);
  });
});

describe('supermarket.ts 场景接线钉子（图1/2/3/5/6/8/10 + 男女分卫）', () => {
  it('员工推车校验、单辆补车绑定、座椅控制器、槽位平滑与 SKU 传送带都接入真实场景', () => {
    const src = source('src/scenes/supermarket/supermarket.ts');
    expect(src).not.toContain('🪧');
    expect(src).not.toContain('🪑');
    expect(src).not.toContain('staffDepositToRack');
    expect(src).not.toContain("staffPickFromReturn('player'");
    expect(src).toContain('canPlayerBorrowShoppingCart');
    expect(src).toContain('canPlayerPushShoppingCart');
    expect(src).toContain('canPlayerUseRestockTrolley');
    // 场景只绑定一份真实车池，实名居民动作到达后才在世界执行器内逐辆取还。
    const actors = source('src/ui/scene/actor/worldNpcs.ts');
    expect(src).toContain('worldNpcs.bindMarketCarts({ pool: cartPool, onChanged: draw })');
    expect(actors).toContain('const carts = this.marketCarts;');
    expect(actors).toContain('progress.firstContact && carts.pool.staffPickFromReturn(id)');
    expect(actors).toContain('if (carts.pool.staffDepositOneToRack(id)) carts.onChanged()');
    expect(actors).not.toContain('staffDepositToRack');
    expect(actors).not.toContain("staffPickFromReturn('player'");
    expect(src).toContain('marketSeatSpecForStation');
    expect(src).toContain('setExternalWalkStandUpHandler(');
    expect(src).toContain('stepRackSlotPositions(');
    expect(src).toContain('marketStaffCartGlides(');
    expect(src).toContain('startCheckoutBelt(');
    expect(src).toContain('stepCheckoutBelt(');
    expect(src).toContain('checkoutBeltItemLocalX(');
    expect(src).toContain('renderParkedCartArt(');
    expect(src).not.toContain('stationId === \'restroom_toilet\'');
    // cart_rack 的增量 key 不得随车辆数量重建 innerHTML（否则槽位平滑推入被冲掉）
    const keyMatch = src.match(/const buildStationKey = [\s\S]*?\n  };/);
    expect(keyMatch, 'buildStationKey body').not.toBeNull();
    const rackCase = keyMatch![0].match(/case 'cart_rack':[\s\S]*?(?=case |\n      default:)/)?.[0] ?? '';
    expect(rackCase).not.toContain('cartPool.rackCount');
  });

  it('进场挂载零 TDZ：MarketSimulation 构造函数同步调用 gateProvider/activeJob 时不得读尚未初始化的 session', () => {
    const src = source('src/scenes/supermarket/supermarket.ts');
    const handleDecl = src.indexOf('let sessionHandle:');
    const activeJobIdx = src.indexOf('const activeJob =');
    const simIdx = src.indexOf('new MarketSimulation({');
    const sessionCreateIdx = src.indexOf('const session = createMarketWorkSession(');
    expect(handleDecl, 'sessionHandle declared').toBeGreaterThanOrEqual(0);
    expect(handleDecl).toBeLessThan(activeJobIdx);
    expect(activeJobIdx).toBeLessThan(simIdx);
    expect(sessionCreateIdx).toBeGreaterThan(simIdx);
    expect(src.slice(sessionCreateIdx)).toContain('sessionHandle = session;');
    const activeJobBody = src.slice(activeJobIdx, src.indexOf('\n', activeJobIdx));
    expect(activeJobBody).not.toMatch(/\bsession\.task/);
    const gpStart = src.indexOf('gateProvider: {');
    const gpEnd = src.indexOf('arrival:', gpStart);
    const gp = src.slice(gpStart, gpEnd);
    expect(gp).not.toMatch(/[^h]\bsession\.usingTrolley\(\)/);
    expect(gp).toContain('sessionHandle');
  });

  it('世界气泡支持居中排版、SVG 图标与边缘夹取后的小尾巴偏移', () => {
    const bubble = source('src/ui/interaction/worldBubble.ts');
    expect(bubble).toContain('iconSvg');
    expect(bubble).toContain('is-centered');
    expect(bubble).toContain('--bubble-tail-shift');
    const css = source('src/styles/base.css');
    expect(css).toContain('.world-bubble.is-centered');
    expect(css).toContain('var(--bubble-tail-shift');
  });
});
