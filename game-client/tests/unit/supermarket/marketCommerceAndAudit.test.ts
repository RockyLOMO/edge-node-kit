import { marketAccessSegments } from '../../../src/core/scene/supermarket/marketLayout';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { applyAction } from '../../../src/core/rules';
import { Rng } from '../../../src/core/rng';
import { RuleError, type Action, type RuleContext } from '../../../src/core/types';
import { createRouteActorState, stepRouteActor } from '../../../src/core/scene/navigation/actorRoutes';
import { runDualSceneContentAudit } from '../../../src/core/scene/contentAudit';
import {
  MARKET_ANCHORS,
  MARKET_DIRECTED_GATES,
  MARKET_MAP_ID,
  buildMarketEntityNav,
  buildMarketEntityRegistry,
  MARKET_PANORAMA_ZONES,
  MARKET_SCENE_DEF,
  MARKET_SKU_SLOTS,
  MARKET_STATIONS,
  buildMarketNavGrid,
  shouldUseStandZoomStrip,
} from '../../../src/core/scene/supermarket/marketCatalog';
import {
  computeSupermarketQuote,
  createOrderSession,
  createSupermarketWorkOrder,
  validateWorkOrderPicked,
} from '../../../src/core/scene/supermarket/marketCommerce';
import type { Vec2 } from '../../../src/core/home/roomNav';
import { PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { isSegmentClear } from '../../../src/core/scene/navigation/collision';
import { checkGates, resetGateState, setGateOpen } from '../../../src/core/scene/mapRegistry';
import { planApproachPath } from '../../../src/core/scene/navigation/spatialAnchors';
import { InFlightItemGuard } from '../../../src/core/scene/interaction/containerTransfer';
import { createSceneOpacityPulse } from '../../../src/ui/motion/workbenchMotion';
import { ItemMotionController, type ItemMotionOptions } from '../../../src/ui/scene/interaction/itemMotionController';
import { SceneScope } from '../../../src/ui/scope';
import { FakeSvgEl } from '../../fakeSvg';
import { freshSave, loadContent, NOW } from '../../helpers';

const content = loadContent();

function tryApply(save: ReturnType<typeof freshSave>, action: Action) {
  const ctx: RuleContext = { now: NOW, journal: [] };
  try {
    applyAction(save, action, content, ctx);
    return { ok: true, journal: ctx.journal, error: null };
  } catch (e) {
    return { ok: false, journal: ctx.journal, error: e as RuleError };
  }
}

describe('M7–M10 星光超市共享 SceneRuntime、商业校验与双场景审计（T29–T54）', () => {
  it('T29 / T49：二维超市寻路网格连通，全部 36 展台 / 29 SKU / 角色锚点均可到达', () => {
    resetGateState();
    const registry = buildMarketEntityRegistry();
    const { inflated } = buildMarketEntityNav(registry, PLAYER_FOOTPRINT);
    const colliders = registry.queryMapColliders(MARKET_MAP_ID);
    const spawn = MARKET_ANCHORS.entranceSpawn;
    const context = { actorKind: 'player', role: 'employee', hasCart: false, cartParked: true, hasValidExitPermit: true } as const;
    const plan = (to: Vec2, origin: Vec2 = spawn) => planApproachPath(inflated, origin, [to], {
      segmentAllowed: (from, next) => !checkGates(MARKET_DIRECTED_GATES, from, [next], context) && isSegmentClear(from, next, PLAYER_FOOTPRINT, colliders),
    });
    expect(MARKET_SCENE_DEF.id).toBe('supermarket');
    expect(MARKET_STATIONS).toHaveLength(36);
    expect(MARKET_SKU_SLOTS).toHaveLength(29);

    const legalPath = (id: string, to: Vec2, origin: Vec2 = spawn) => {
      const route = plan(to, origin);
      expect(['already_in_range', 'path_found'], id).toContain(route.status);
      if (route.status !== 'path_found') return;
      expect(checkGates(MARKET_DIRECTED_GATES, origin, route.path, context), id).toBeNull();
      let from: Vec2 = origin;
      for (const next of route.path) {
        expect(isSegmentClear(from, next, PLAYER_FOOTPRINT, colliders), id).toBe(true);
        from = next;
      }
      expect(Math.hypot(from.x - to.x, from.y - to.y), id).toBeLessThanOrEqual(6);
    };
    for (const st of MARKET_STATIONS) {
      for (const { from, to } of marketAccessSegments(spawn, { x: st.standX, y: st.standY })) {
        legalPath(`station ${st.id}`, to, from);
      }
    }
    for (const slot of MARKET_SKU_SLOTS) legalPath(`sku ${slot.item.id}`, { x: slot.standX, y: slot.standY });
    for (const key of ['customerQueue', 'exitTarget', 'leoPos'] as const) legalPath(key, MARKET_ANCHORS[key]);

    const cross = plan(MARKET_ANCHORS.customerQueue);
    expect(cross.status).toBe('path_found');
    if (cross.status === 'path_found') {
      expect(cross.path.length).toBeGreaterThanOrEqual(1);
      expect(cross.totalLength).toBeGreaterThan(220);
      expect(cross.shouldJog).toBe(true);
    }

    try {
      setGateOpen('gate_one_way_entry', false);
      // 员工在仅关闭单向入口闸时仍可经员工通道进入卖场
      expect(plan(MARKET_ANCHORS.customerQueue).status).toBe('path_found');
      setGateOpen('gate_staff_entry', false);
      expect(plan(MARKET_ANCHORS.customerQueue).status).toBe('unreachable');
      expect(plan(MARKET_ANCHORS.playerSpawn).status).toBe('already_in_range');
    } finally {
      resetGateState();
    }
  });

  it('补充建议 #3：iPad 横屏直接点击有足够热区的 SKU', () => {
    expect(shouldUseStandZoomStrip(MARKET_SKU_SLOTS[0], 1180, 600, 820)).toBe(false);
  });

  it.skip('PC 直点 SKU，Galaxy S10 矮屏开启展台放大卡条 @frozen-device', () => {
    const sampleSlot = MARKET_SKU_SLOTS[0];
    expect(shouldUseStandZoomStrip(sampleSlot, 1280, 620, 800)).toBe(false);
    expect(shouldUseStandZoomStrip(sampleSlot, 720, 760, 320)).toBe(true);
    expect(shouldUseStandZoomStrip(sampleSlot, 640, 760, 300)).toBe(true);
  });

  it('T30：超市路人 wander 与打工顾客 fixed 路线在同种子下完全可复现，无瞬移', () => {
    const grid = buildMarketNavGrid();
    const zoneBounds = new Map(MARKET_PANORAMA_ZONES.map((z) => [z.id, { minX: z.minX, maxX: z.maxX }]));
    const anchors = new Map([
      ['entranceSpawn', MARKET_ANCHORS.entranceSpawn],
      ['playerSpawn', MARKET_ANCHORS.playerSpawn],
      ['petSpawn', MARKET_ANCHORS.petSpawn],
      ['customerQueue', MARKET_ANCHORS.customerQueue],
      ['exitTarget', MARKET_ANCHORS.exitTarget],
    ]);

    const runReplay = () => {
      const rng = new Rng(20261207);
      let actor = createRouteActorState('passer_0', { x: 240, y: 344 }, {
        kind: 'wander',
        zoneIds: ['produce', 'fresh', 'checkout'],
        dwellMs: [200, 400],
      });
      const trace: Array<{ x: number; y: number }> = [];
      for (let i = 0; i < 60; i += 1) {
        const res = stepRouteActor(actor, {
          nav: grid,
          anchors,
          zoneBounds,
          actorPositions: new Map(),
          walkSpeed: 72,
          dtMs: 100,
          rng: () => rng.next(),
        });
        actor = res.state;
        expect(res.moved).toBeLessThanOrEqual(8.5);
        trace.push({ x: Math.round(actor.x * 10) / 10, y: Math.round(actor.y * 10) / 10 });
      }
      return trace;
    };

    const first = runReplay();
    const second = runReplay();
    expect(first).toEqual(second);
    expect(first[0]).not.toEqual(first[first.length - 1]);

    // 打工顾客 fixed 路线能平滑走入排队点
    let cust = createRouteActorState(
      'work_cust',
      MARKET_ANCHORS.entranceSpawn,
      { kind: 'fixed', waypoints: ['customerQueue'], loop: false },
      'right',
    );
    for (let i = 0; i < 200; i += 1) {
      cust = stepRouteActor(cust, {
        nav: grid,
        anchors,
        zoneBounds,
        actorPositions: new Map(),
        walkSpeed: 88,
        dtMs: 100,
        rng: () => 0.5,
      }).state;
    }
    expect(Math.hypot(cust.x - MARKET_ANCHORS.customerQueue.x, cust.y - MARKET_ANCHORS.customerQueue.y)).toBeLessThan(24);
  });

  it('T34 / T35 / T36：打工工单排除在场路人、英语语法自然、未拣齐或飞行中禁止结账', () => {
    const excluded = ['claire', 'anna'];
    const order = createSupermarketWorkOrder(2, new Rng(12345), excluded, 'work-order-1');
    expect(excluded).not.toContain(order.npcId);
    expect(order.items.length).toBeGreaterThanOrEqual(2);
    expect(order.spokenLines.length).toBe(order.items.length);
    for (const line of order.spokenLines) {
      expect(line).not.toMatch(/\btomatos\b|\bfishs\b|\bmilks\b|\bcheeses\b/i);
    }

    // 1. 什么都没拿：严禁结账
    const emptyCheck = validateWorkOrderPicked(order, new Map(), false);
    expect(emptyCheck.complete).toBe(false);
    expect(emptyCheck.reason).toBe('incomplete');
    expect(emptyCheck.missing.length).toBe(order.items.length);

    // 2. 全部拿齐但仍有在途飞行物：严禁结账
    const picked = new Map(order.items.map((i) => [i.item.id, i.qty]));
    const inFlightCheck = validateWorkOrderPicked(order, picked, true);
    expect(inFlightCheck.complete).toBe(false);
    expect(inFlightCheck.reason).toBe('in_flight');

    // 3. 全部拿齐且无飞行物：放行
    const readyCheck = validateWorkOrderPicked(order, picked, false);
    expect(readyCheck.complete).toBe(true);
    expect(readyCheck.missing).toHaveLength(0);
  });

  it('T37 / T38 / T40：超市权威报价重算、防篡改总价、防重复扣款/重发工资、保留其它门店', () => {
    const save = freshSave(content);
    const startCoins = save.inventory.coins; // 60

    // 1. 权威报价重算：2×apple(3) + 1×milk(5) = 11
    const quote = computeSupermarketQuote(
      [
        { id: 'apple', kind: 'pantry', qty: 2 },
        { id: 'milk', kind: 'pantry', qty: 1 },
      ],
      { content, ownedThemes: save.inventory.ownedThemes },
    );
    expect(quote.ok).toBe(true);
    expect(quote.total).toBe(11);

    // 2. 伪造 total=1 企图低价买单 → 规则核心拒绝
    const tampered = tryApply(save, {
      type: 'checkoutPurchase',
      scene: 'supermarket',
      orderId: 'order_tampered_1',
      goods: [
        { id: 'apple', kind: 'pantry', qty: 2 },
        { id: 'milk', kind: 'pantry', qty: 1 },
      ],
      total: 1,
      paid: { 1: 1 },
    });
    expect(tampered.ok).toBe(false);
    expect(save.inventory.coins).toBe(startCoins);

    // 3. 未知 SKU / 非法数量 → 规则核心拒绝
    const unknownSku = tryApply(save, {
      type: 'checkoutPurchase',
      scene: 'supermarket',
      orderId: 'order_bad_sku',
      goods: [{ id: 'magic_unicorn_999', kind: 'pantry', qty: 1 }],
      total: 1,
      paid: { 1: 1 },
    });
    expect(unknownSku.ok).toBe(false);

    const badQty = computeSupermarketQuote(
      [{ id: 'apple', kind: 'pantry', qty: 0 }],
      { content, ownedThemes: save.inventory.ownedThemes },
    );
    expect(badQty.ok).toBe(false);

    // 4. 合法超市结账 + 同 orderId 重试不双扣
    const session = createOrderSession('customer', quote.lines, 'order_stable_42');
    const firstPay = tryApply(save, {
      type: 'checkoutPurchase',
      scene: 'supermarket',
      orderId: session.orderId,
      goods: [
        { id: 'apple', kind: 'pantry', qty: 2 },
        { id: 'milk', kind: 'pantry', qty: 1 },
      ],
      total: quote.total,
      paid: { 10: 1, 1: 1 },
    });
    expect(firstPay.ok).toBe(true);
    expect(save.inventory.coins).toBe(startCoins - 11);
    expect(save.inventory.pantry?.apple).toBe(2);
    expect(save.inventory.pantry?.milk).toBe(1);

    // 相同 orderId 再次提交必须被规则核心拒绝，绝不双扣币或双入库
    const dupPay = tryApply(save, {
      type: 'checkoutPurchase',
      scene: 'supermarket',
      orderId: session.orderId,
      goods: [
        { id: 'apple', kind: 'pantry', qty: 2 },
        { id: 'milk', kind: 'pantry', qty: 1 },
      ],
      total: quote.total,
      paid: { 10: 1, 1: 1 },
    });
    expect(dupPay.ok).toBe(false);
    expect(save.inventory.coins).toBe(startCoins - 11);
    expect(save.inventory.pantry?.apple).toBe(2);

    // 5. 购买已拥有主题必须被拒
    const ownedThemeId = save.inventory.ownedThemes[0];
    const dupThemeQuote = computeSupermarketQuote(
      [{ id: ownedThemeId, kind: 'theme', qty: 1 }],
      { content, ownedThemes: save.inventory.ownedThemes },
    );
    expect(dupThemeQuote.ok).toBe(false);

    // 6. 打工结账同 orderId 不双发工资
    const coinsBeforeWork = save.inventory.coins;
    const work1 = tryApply(save, {
      type: 'checkoutWork',
      shop: 'supermarket',
      orderId: 'work_stable_99',
      dimension: 'math_checkout',
      attempt: {
        independent: true,
        hintsUsed: 0,
        elapsedSec: 1.2,
      },
    });
    expect(work1.ok).toBe(true);
    const coinsAfterWork = save.inventory.coins;
    expect(coinsAfterWork).toBeGreaterThan(coinsBeforeWork);

    const workDup = tryApply(save, {
      type: 'checkoutWork',
      shop: 'supermarket',
      orderId: 'work_stable_99',
      dimension: 'math_checkout',
      attempt: {
        independent: true,
        hintsUsed: 0,
        elapsedSec: 1.2,
      },
    });
    expect(workDup.ok).toBe(false);
    expect(save.inventory.coins).toBe(coinsAfterWork);

    // 7. 非法库存条目不能扣款，烘焙坊售卖的真实甜点可正常结算。
    const invalid = tryApply(save, {
      type: 'checkoutPurchase', scene: 'bakery', orderId: 'bakery_invalid_sku',
      goods: [{ id: 'cake', kind: 'pantry', qty: 1 }], total: 8, paid: { 5: 1, 1: 3 },
    });
    expect(invalid.ok).toBe(false);
    expect(save.inventory.coins).toBe(coinsAfterWork);
    const bakeryRes = tryApply(save, {
      type: 'checkoutPurchase',
      scene: 'bakery',
      orderId: 'bakery_legacy_1',
      goods: [{ id: 'pink_donut', kind: 'treat', qty: 2 }],
      total: 8,
      paid: { 5: 1, 1: 3 },
    });
    expect(bakeryRes.ok).toBe(true);
    expect(save.inventory.coins).toBe(coinsAfterWork - 8);
  });

  it('T48 / T52 / T54：双场景全量内容审计 0 错误（64 家具 + 内置 + 8 小物品 + 29 超市 SKU + 36 展台 + 真实主题名）', () => {
    const report = runDualSceneContentAudit(content);
    expect(report.errors, report.errors.join('\n')).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.furnitureCount).toBeGreaterThanOrEqual(64);
    expect(report.marketSkuCount).toBe(29);
    expect(report.marketStationCount).toBe(36);
  });

  it('T53 架构复用证明：共享层零业务耦合、core 零 DOM、小屋与超市共用 SceneRuntime、旧超市/小屋停靠代码零残留', () => {
    const rootDir = new URL('../../../src', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

    // 1. 共享核心层（不含场景配置 marketCatalog/marketCommerce/contentAudit）禁止反向依赖任何场景或 DOM
    const coreSceneDir = join(rootDir, 'core', 'scene');
    const sharedCoreFiles = readdirSync(coreSceneDir, { recursive: true, encoding: 'utf8' }).filter(
      (f) => f.endsWith('.ts') && !['marketCatalog.ts', 'marketCommerce.ts', 'contentAudit.ts'].includes(f.split(/[\\/]/).at(-1) ?? f),
    );
    expect(sharedCoreFiles.length).toBeGreaterThanOrEqual(5);
    for (const f of sharedCoreFiles) {
      const code = readFileSync(join(coreSceneDir, f), 'utf8');
      expect(code, `core/scene/${f} 不得引入场景文件`).not.toMatch(/from\s+['"][^'"]*(scenes\/|roomEditor|homeKitchen|shopStage|shopRoom)/);
      expect(code, `core/scene/${f} 不得依赖 DOM/window/document/indexedDB`).not.toMatch(/\b(document\.|window\.|HTMLElement|SVGSVGElement|indexedDB|fetch\()/);
    }

    // 2. 共享 UI 运行层（ui/scene/*.ts）禁止反向依赖 home 或 supermarket
    const uiSceneDir = join(rootDir, 'ui', 'scene');
    const sharedUiFiles = readdirSync(uiSceneDir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
    expect(sharedUiFiles.length).toBeGreaterThanOrEqual(6);
    for (const f of sharedUiFiles) {
      const code = readFileSync(join(uiSceneDir, f), 'utf8');
      expect(code, `ui/scene/${f} 不得反向依赖场景`).not.toMatch(/from\s+['"][^'"]*(scenes\/home|scenes\/supermarket|roomEditor|homeKitchen|shopStage|shopRoom)/);
    }

    // 3. 超市真实复用共享层，绝不再引入旧 LivingShopStage / shopRoom
    const marketCode = readFileSync(join(rootDir, 'scenes/supermarket/supermarket.ts'), 'utf8');
    expect(marketCode).not.toMatch(/from\s+['"][^'"]*(shopStage|shopRoom)/);
    expect(marketCode).not.toMatch(/\bnew\s+LivingShopStage\b/);
    for (const sym of [
      'SceneRuntime',
      'EntityInteractionPanel',
      'SceneVoiceQueue',
      'ItemMotionController',
      'LandscapeViewportController',
      'bindIndoorControls(',
      'indoorGroundTap(',
      'applyCountedTransfer',
      'openCheckoutCounter',
    ]) {
      expect(marketCode, `supermarket.ts 必须真实复用 ${sym}`).toContain(sym);
    }

    const indoor = readFileSync(join(uiSceneDir, 'interaction/indoorControls.ts'), 'utf8');
    expect(indoor).toContain('new IndoorPointer');
    expect(indoor).toContain('arbitratePointerGesture(');
    expect(indoor).toContain('logicalTapPoint(');

    // 4. 小屋真实复用共享层，且已彻底清除旧底部 dock 残余代码
    const roomEditorCode = readFileSync(join(rootDir, 'activities/home/roomEditor.ts'), 'utf8');
    for (const sym of ['SceneRuntime', 'EntityInteractionPanel', 'SceneVoiceQueue', 'ItemMotionController', 'LandscapeViewportController', 'DragGhostController', 'new IndoorPointer', 'indoorGroundTap(']) {
      expect(roomEditorCode, `roomEditor.ts 必须真实复用 ${sym}`).toContain(sym);
    }
    for (const dead of ['openToiletDock', 'openPlayerDock', 'renderPlayerDock', 'EXTRA_CHAR_ACTIONS']) {
      expect(roomEditorCode, `roomEditor.ts 不得残留旧代码 ${dead}`).not.toContain(dead);
    }
  });
});

function useVisibleSceneClock() {
  const ticks = new Set<(dtMs: number) => void>();
  const commits = new Set<() => void>();
  return {
    onTick(listener: (dtMs: number) => void) {
      ticks.add(listener);
      return () => { ticks.delete(listener); };
    },
    onCommit(listener: () => void) {
      commits.add(listener);
      return () => { commits.delete(listener); };
    },
    frame(dtMs: number): void {
      for (const tick of ticks) tick(dtMs);
      for (const commit of commits) commit();
    },
    get listeners(): number { return ticks.size + commits.size; },
  };
}

function withMotionDocument(use: (scope: SceneScope, settings: { motion?: string }) => void): void {
  const scope = new SceneScope();
  const settings: { motion?: string } = {};
  vi.stubGlobal('document', {
    documentElement: { dataset: settings },
    createElementNS: (_ns: string, tag: string) => new FakeSvgEl(tag),
  });
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
  try { use(scope, settings); }
  finally {
    scope.dispose();
    vi.unstubAllGlobals();
  }
}

const travelOptions = (token: number, onComplete: () => void, onCancel?: () => void): ItemMotionOptions => ({
  itemKey: 'test-flight', token, artworkSvg: '<circle r="3" />',
  from: { x: 0, y: 0 }, to: { x: 100, y: 20 }, durationMs: 260, arcHeight: 13,
  onComplete, onCancel,
});

describe('可见场景时钟上的公共物品动效', () => {
  it('无需 SVG 或 GSAP 也按真实到达时刻提交，重复 token 复用活动句柄', () => {
    withMotionDocument((scope) => {
      const clock = useVisibleSceneClock();
      const guard = new InFlightItemGuard();
      const arrived = vi.fn();
      const duplicate = vi.fn();
      const motion = new ItemMotionController(scope, guard, clock);
      const first = motion.play(travelOptions(1, arrived));
      expect(motion.play(travelOptions(1, duplicate))).toBe(first);
      expect(motion.movingKeys()).toEqual(new Set(['test-flight']));
      expect(guard.isLocked('test-flight')).toBe(true);

      clock.frame(249);
      clock.frame(0);
      expect(arrived).not.toHaveBeenCalled();
      clock.frame(11);
      expect(arrived).toHaveBeenCalledTimes(1);
      expect(duplicate).not.toHaveBeenCalled();
      expect(motion.isMoving('test-flight')).toBe(false);
      expect(guard.isLocked('test-flight')).toBe(false);
    });
  });

  it('入篮投放面命中忽略压在车斗前的角色/宠物身体，但仍拒绝弹窗遮挡、他人车篮与过小热区', () => {
    withMotionDocument((scope) => {
      const motion = new ItemMotionController(scope, new InFlightItemGuard(), useVisibleSceneClock());
      const makeDrop = (w: number, h: number) => {
        const el: Record<string, unknown> = {
          getBoundingClientRect: () => ({ width: w, height: h }),
        };
        el.closest = (sel: string) => (sel === '[data-item-drop]' ? el : null);
        return el as unknown as Element;
      };
      const makeCover = (attr?: string) => {
        const el: Record<string, unknown> = {};
        el.closest = (sel: string) => (attr && sel === attr ? el : null);
        return el as unknown as Element;
      };
      const drop = makeDrop(64, 60);
      const small = makeDrop(40, 40);
      const pet = makeCover('[data-entity]');
      const npc = makeCover('[data-npc-id]');
      const panel = makeCover();
      const mine = new Set<Element>([drop, small]);
      const owner = { isConnected: true, contains: (el: Element) => mine.has(el) } as unknown as Element;
      const point = { clientX: 10, clientY: 20 };
      const doc = document as unknown as { createElementNS: unknown; elementsFromPoint: () => Element[] };
      const realCreate = doc.createElementNS;
      const setStack = (stack: Element[]) => { doc.elementsFromPoint = () => stack; };

      setStack([drop]);
      expect(motion.hitsDropSurface(owner, point), '未起滑预览时不判入篮').toBe(false);

      motion.attachFxLayer({ isConnected: true, append() {}, ownerSVGElement: { setAttribute() {}, removeAttribute() {} } } as unknown as SVGGElement);
      doc.createElementNS = () => ({ setAttribute() {}, innerHTML: '', isConnected: true, remove() {} });
      try {
        expect(motion.beginPreview('<circle r="3" />', { x: 0, y: 0 })).toBe(true);
        setStack([drop]);
        expect(motion.hitsDropSurface(owner, point)).toBe(true);
        setStack([pet, npc, drop]);
        expect(motion.hitsDropSurface(owner, point), '宠物或路人热区不挡入篮').toBe(true);
        setStack([panel, pet, drop]);
        expect(motion.hitsDropSurface(owner, point), '面板/设施遮挡仍拒绝').toBe(false);
        setStack([small]);
        expect(motion.hitsDropSurface(owner, point), '小于 48px 的投放面拒绝').toBe(false);
        mine.clear();
        setStack([drop]);
        expect(motion.hitsDropSurface(owner, point), '非本车投放面拒绝').toBe(false);
      } finally {
        doc.createElementNS = realCreate;
      }
    });
  });

  it('代理只有一份，固定在原有弧线，换图层和降动效不更改飞行事务', () => {
    withMotionDocument((scope, settings) => {
      const clock = useVisibleSceneClock();
      const guard = new InFlightItemGuard();
      const firstLayer = new FakeSvgEl('g');
      const secondLayer = new FakeSvgEl('g');
      const arrived = vi.fn();
      const motion = new ItemMotionController(scope, guard, clock);
      motion.attachFxLayer(firstLayer as unknown as SVGGElement);
      motion.play(travelOptions(1, arrived));
      const proxy = firstLayer.firstElementChild;
      expect(proxy?.getAttribute('transform')).toBe('translate(0.0 0.0) scale(1.000)');
      expect(proxy?.getAttribute('pointer-events')).toBe('none');
      clock.frame(130);
      expect(proxy?.getAttribute('transform')).toBe('translate(87.5 4.5) scale(1.140)');
      motion.attachFxLayer(secondLayer as unknown as SVGGElement);
      expect(firstLayer.children).toHaveLength(0);
      expect(secondLayer.firstElementChild).toBe(proxy);

      settings.motion = 'off';
      clock.frame(30);
      expect(proxy?.getAttribute('transform')).toBe('translate(100.0 20.0) scale(1.000)');
      expect(arrived).not.toHaveBeenCalled();
      clock.frame(100);
      expect(arrived).toHaveBeenCalledTimes(1);
      expect(secondLayer.children).toHaveLength(0);
    });
  });

  it('先取消旧 token，允许同 token 延续下一段，离场立即释放且不会到达', () => {
    withMotionDocument((scope) => {
      const clock = useVisibleSceneClock();
      const guard = new InFlightItemGuard();
      const motion = new ItemMotionController(scope, guard, clock);
      const oldCancel = vi.fn();
      const oldArrival = vi.fn();
      const newArrival = vi.fn();
      const bounceCancel = vi.fn();
      const old = motion.play(travelOptions(1, oldArrival, oldCancel));
      const firstLeg = motion.play(travelOptions(2, () => {
        motion.play(travelOptions(2, newArrival, bounceCancel));
      }));
      expect(oldCancel).toHaveBeenCalledTimes(1);
      old.cancel();
      expect(motion.isMoving('test-flight')).toBe(true);
      clock.frame(260);
      expect(oldArrival).not.toHaveBeenCalled();
      expect(newArrival).not.toHaveBeenCalled();
      expect(motion.isMoving('test-flight')).toBe(true);
      firstLeg.cancel();
      expect(motion.isMoving('test-flight')).toBe(true);
      scope.dispose();
      expect(clock.listeners).toBe(0);
      expect(guard.isLocked('test-flight')).toBe(false);
      expect(bounceCancel).toHaveBeenCalledTimes(1);
      clock.frame(500);
      expect(newArrival).not.toHaveBeenCalled();
    });
  });

  it('减少动效时保留 45ms 的到达顺序，结账闪光可替换、衰减和清理', () => {
    withMotionDocument((scope, settings) => {
      const clock = useVisibleSceneClock();
      const guard = new InFlightItemGuard();
      const arrival = vi.fn();
      const motion = new ItemMotionController(scope, guard, clock);
      const makeLight = () => Object.assign(new FakeSvgEl('path'), { isConnected: true });
      const oldLight = makeLight();
      const light = makeLight();
      oldLight.setAttribute('opacity', '0');
      light.setAttribute('opacity', '.12');
      const flash = createSceneOpacityPulse(scope, clock);
      flash(oldLight as unknown as SVGElement);
      clock.frame(157.5);
      expect(Number(oldLight.getAttribute('opacity'))).toBeCloseTo(.75, 2);
      flash(light as unknown as SVGElement);
      expect(oldLight.getAttribute('opacity')).toBe('0');
      expect(light.getAttribute('opacity')).toBe('.9');

      settings.motion = 'off';
      motion.play(travelOptions(1, arrival));
      clock.frame(44);
      expect(arrival).not.toHaveBeenCalled();
      expect(light.getAttribute('opacity')).toBe('0.850');
      clock.frame(1);
      expect(arrival).toHaveBeenCalledTimes(1);
      scope.dispose();
      expect(light.getAttribute('opacity')).toBe('.12');
      expect(clock.listeners).toBe(0);
    });
  });
});
