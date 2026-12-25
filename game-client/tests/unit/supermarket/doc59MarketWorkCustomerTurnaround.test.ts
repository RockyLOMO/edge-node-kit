/**
 * 59 号超市工单顾客：同一位居民上一单刚离场、这一单又是她（50–60 集成验收 2026-12-16 修）。
 *
 * 现象（真实浏览器，`supermarket.doc59.spec.ts`）：收银员那单刚结算，顾客（小枫哥哥）往出口走；紧接着接采购帮手，新货单的顾客
 * 又是她。她走出画面时 sim 的工单顾客记录就清了，可租约要到走出出口才结束——这时候再借，申请是幂等的，拿回的还是离场那一笔。
 * 以前 sim 只认「记录还在且在离场」这一种情况，记录已经清了就当成新顾客直接接管：她照旧走完离场、租约结束，工单一直停在
 * 「等待接待」（服务端那张要到截止时刻才过期）。
 * 修法：sim 另记着离场那一笔租约的 serial（租约结束才清）；新一张单的顾客借回来的正是这一笔时，续一段让她折回排队位。
 *
 * 时钟固定在 10:30：这位顾客此刻在日程的哪一站由 worldClock.now() 决定。她正坐在广场长椅上的时段（克莱尔镇长 18:00–20:30
 * 在东侧长椅、12:00–13:05 在西侧长椅）这条用例会失败——第一笔租约把落座进度清零、人还没走出长椅，这时续租约按座位点算路线，
 * 走不出去，被拒（2026-12-18 20:15 第五轮三机验证实测；把时钟拨到 10:30 同一份代码通过）。玩法里走不到这个窗口：工单结束前
 * 她早已走到排队位。10:30 她站在镇长问候点，和端到端的 E2E_CLOCK 默认值一致。
 *
 * 用真实的 SceneRuntime（捕获的 RAF 驱动 tick）、真实的 MarketSimulation 和真实的 worldNpcs 租约；只把「这位居民在不在画面里」
 * 换成测试可控的替身（居民自己的走位时间线在 Node 里不推进）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SceneRuntime } from '../../../src/ui/scene/sceneRuntime';
import { SceneScope } from '../../../src/ui/scope';
import { MarketSimulation, type MarketGatePolicyProvider } from '../../../src/activities/supermarket/marketSimulation';
import { MARKET_ANCHORS, MARKET_MAP_ID, MARKET_WORLD_H, MARKET_WORLD_W } from '../../../src/core/scene/supermarket/marketCatalog';
import { MARKET_CUSTOMER_STOPS, marketCustomerParticipantRequest } from '../../../src/core/service/venues/supermarket';
import { worldNpcs } from '../../../src/ui/scene/actor/worldNpcs';
import { worldClock } from '../../../src/core/scene/clock/worldClock';
import { SUPERMARKET_CUSTOMERS } from '../../../src/core/scene/supermarket/marketCommerce';
import { FakeSvgEl, parseFakeSvg } from '../../fakeSvg';
import { freshSave, loadContent } from '../../helpers';

/** 捕获 requestAnimationFrame：每个 frame() 跑一帧 SceneRuntime 的 tick → commit */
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

/** 居民在画面里的样子（只带 sim 判断到位 / 在场所需的字段） */
interface ViewLike {
  x: number;
  y: number;
  placement: { kind: string; leg?: { kind: string; at?: { anchorId?: string } } };
}

const NO_GATE: MarketGatePolicyProvider = {
  role: () => 'customer',
  hasCart: () => false,
  hasValidExitPermit: () => false,
  hasUnpaidItems: () => false,
} as unknown as MarketGatePolicyProvider;

describe('59 超市工单顾客：上一单的离场租约还没结束，新一张单又是她 → 折回排队位', () => {
  const cleanups: Array<() => void> = [];
  /** 2026-12-16 10:30，小镇时间（Asia/Shanghai）：克莱尔镇长站在镇长问候点（见文件头） */
  const FIXED_NOW = Date.UTC(2026, 11, 16, 2, 30, 0);
  afterEach(() => {
    for (const c of cleanups.splice(0).reverse()) c();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('记录已经清了（她出了画面）也认得出是离场那一笔：续一段回排队位，不是接管一笔快结束的租约', () => {
    vi.stubGlobal('document', { createElementNS: (_ns: string, tag: string) => new FakeDocEl(tag) });
    vi.spyOn(worldClock, 'now').mockReturnValue(FIXED_NOW);
    const raf = captureRaf();
    cleanups.push(() => raf.restore());
    const content = loadContent();
    const save = freshSave(content);
    const scope = new SceneScope();
    const runtime = new SceneRuntime({
      sceneId: 'supermarket',
      sessionId: 'sess-market-turnaround',
      scope,
      cameraBounds: { worldMinX: 0, worldMaxX: MARKET_WORLD_W, worldMinY: 0, worldMaxY: MARKET_WORLD_H, cameraAxes: 'xy', viewH: 360, defaultViewW: 518 },
    });
    const exited: string[] = [];
    const arrived: string[] = [];
    const sim = new MarketSimulation({
      runtime,
      content,
      gateProvider: NO_GATE,
      arrival: { point: { ...MARKET_ANCHORS.playerSpawn }, petPoint: { ...MARKET_ANCHORS.petSpawn }, facing: 'right' },
      playerArt: { look: { appearance: save.profile.appearance, outfit: save.profile.outfit } },
      pet: null,
      cb: {
        onWorkCustomerArrived: () => void arrived.push('arrived'),
        onWorkCustomerExited: () => void exited.push('exited'),
      },
    });
    cleanups.push(() => scope.dispose());
    runtime.enter();

    const npcId = SUPERMARKET_CUSTOMERS[0]!.npcId;
    worldNpcs.prewarm([npcId]);
    cleanups.push(() => worldNpcs.endLease(npcId));
    const request = marketCustomerParticipantRequest(
      {
        taskId: 'mwork_turn',
        job: 'shopping_assistant',
        difficulty: 1,
        targets: [],
        order: { npcId, customerEn: 'Customer', customerZh: '顾客', items: [], spokenLines: [], total: 0, orderId: 'mwork_turn' },
        restock: null,
        contentLost: false,
        serverTaskId: 'mwt_turn',
        picked: new Map(),
        carried: new Map(),
        delivered: new Map(),
        usingTrolley: false,
      } as never,
      { participantPolicyId: 'supermarket' } as never,
    );
    expect(request.stops).toBe(MARKET_CUSTOMER_STOPS);

    // 「这位居民在不在画面里、走到了哪一站」由测试给：一开始不在店里
    let view: ViewLike | null = null;
    const layer = (sim as unknown as { npcLayer: { viewOf: (id: string) => ViewLike | null } }).npcLayer;
    const realViewOf: (id: string) => ViewLike | null = layer.viewOf.bind(layer);
    layer.viewOf = (id: string) => (id === npcId ? view : realViewOf(id));

    // 1) 第一张单：借到她 → 接管走位 → 走到排队位（到位）
    const first = worldNpcs.requestParticipant(request);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    sim.spawnWorkCustomer(first.handle, 'Customer', '顾客');
    view = { x: 720, y: 808, placement: { kind: 'act', leg: { kind: 'act', at: { anchorId: 'm_queue_2' } } } };
    raf.frame(16);
    expect(arrived).toEqual(['arrived']);

    // 2) 第一张单结束：她往出口走（租约续成离场，serial 变了）
    sim.dismissWorkCustomer();
    const leaving = worldNpcs.leaseHandle(npcId);
    expect(leaving, '离场路上租约还在').not.toBeNull();
    expect(leaving?.serial).not.toBe(first.handle.serial);
    expect(sim.getWorkCustomer()?.phase).toBe('exiting');

    // 3) 她走出画面：记录清掉、场景收到「顾客已离店」，但租约还没结束（要到走出出口才结束）
    view = null;
    raf.frame(16);
    expect(exited).toEqual(['exited']);
    expect(worldNpcs.leaseHandle(npcId)?.serial, '出了画面租约仍在').toBe(leaving?.serial);

    // 4) 新一张单的顾客又是她：申请幂等，拿回的就是离场那一笔
    const again = worldNpcs.requestParticipant(request);
    expect(again).toMatchObject({ ok: true, handle: { serial: leaving?.serial } });
    if (!again.ok) return;
    sim.spawnWorkCustomer(again.handle, 'Customer', '顾客');

    // 续了一段（新的 serial）：她折回排队位，不是继续走完离场
    const turned = worldNpcs.leaseHandle(npcId);
    expect(turned, '租约还在').not.toBeNull();
    expect(turned?.serial, '离场那一笔被续成了回排队位').not.toBe(leaving?.serial);
    view = { x: 176, y: 844, placement: { kind: 'walk', leg: { kind: 'walk' } } };
    expect(sim.getWorkCustomer()).toMatchObject({ npcId, phase: 'entering' });

    // 对照：租约真的结束以后（她走出出口）再借，是一笔全新的租约——照常接管
    worldNpcs.endLease(npcId, turned ?? undefined);
    const fresh = worldNpcs.requestParticipant(request);
    expect(fresh).toMatchObject({ ok: true });
    if (!fresh.ok) return;
    expect(fresh.handle.serial).not.toBe(turned?.serial);
    sim.spawnWorkCustomer(fresh.handle, 'Customer', '顾客');
    expect(worldNpcs.leaseHandle(npcId)?.serial, '新借的租约原样接管，不再续').toBe(fresh.handle.serial);
    expect(MARKET_MAP_ID).toBe('supermarket');
  });
});
