/**
 * 超市职员召回：到岗以后被路人挤开（66 号接力验证时发现，主干上已有）。
 *
 * 现象（真实浏览器，`supermarket.doc59.spec.ts`）：收银员在岗时点收银台找老板，主角绕过柜台左端走向排队位，正好经过老板的岗位，
 * 把他挤开。召回在他到岗那一刻就算完成了；他被挤开以后没人把他叫回岗位（租约到位以后不再自己走回那一站），
 * 场景里「等他回岗位再开菜单」的那条等待一直等不到——老板菜单再也不开，收银员那一单做不下去。
 *
 * 规则：召回还被要求留在岗位上（keepStaffAtPost）时，到岗后被挤开就从当前位置续一段同一条租约走回去，
 * 回到岗位时和第一次到岗一样发 onStaffAtPost；不要求留岗的召回照旧到岗 1.5 秒后结束，不会把人叫回去。
 *
 * 用真实的 SceneRuntime、MarketSimulation 和 worldNpcs 租约（每步直接推进 sim 的 tick，墙上时钟跟着走）；
 * 只把「老板此刻在画面里的位置」换成测试可控的替身（居民自己的走位在 Node 里不推进）。时钟从 10:30 起步（老板在岗）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SceneRuntime } from '../../../src/ui/scene/sceneRuntime';
import { SceneScope } from '../../../src/ui/scope';
import { MarketSimulation, type MarketGatePolicyProvider } from '../../../src/activities/supermarket/marketSimulation';
import { MARKET_ANCHORS, MARKET_WORLD_H, MARKET_WORLD_W } from '../../../src/core/scene/supermarket/marketCatalog';
import { MARKET_STAFF } from '../../../src/core/scene/actor/npcSchedules';
import { MARKET_NPC_STANDS } from '../../../src/core/scene/supermarket/marketLayout';
import { worldNpcs } from '../../../src/ui/scene/actor/worldNpcs';
import { worldClock } from '../../../src/core/scene/clock/worldClock';
import { FakeSvgEl, parseFakeSvg } from '../../fakeSvg';
import { freshSave, loadContent } from '../../helpers';

/** Node 里没有 requestAnimationFrame：给一个空实现（SceneRuntime 进场时会登记一帧）；推进不靠它，见下面的 tick */
function stubRaf(): { restore(): void } {
  const origRaf = globalThis.requestAnimationFrame;
  const origCaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (() => 1) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = (() => undefined) as typeof cancelAnimationFrame;
  return {
    restore(): void {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
    },
  };
}

/** 人物节点要的最小 DOM 替身（同 doc59MarketWorkCustomerTurnaround） */
class FakeDocEl extends FakeSvgEl {
  append(...nodes: FakeSvgEl[]): void {
    for (const n of nodes) this.appendChild(n);
  }
  set innerHTML(markup: string) {
    this.children.length = 0;
    for (const child of parseFakeSvg(markup, 'g').children) this.appendChild(child);
  }
  get innerHTML(): string {
    return '';
  }
}

interface ViewLike {
  x: number;
  y: number;
  walking: boolean;
  placement: { kind: string; leg?: { kind: string; at?: { anchorId?: string } } };
}

const NO_GATE: MarketGatePolicyProvider = {
  role: () => 'customer',
  hasCart: () => false,
  hasValidExitPermit: () => false,
  hasUnpaidItems: () => false,
} as unknown as MarketGatePolicyProvider;

/** 2026-12-16 10:30，小镇时间（Asia/Shanghai） */
const FIXED_NOW = Date.UTC(2026, 11, 16, 2, 30, 0);
const { id: bossId, post: bossPost } = MARKET_STAFF.manager;
const bossStand = MARKET_NPC_STANDS[bossPost];

function setup(keepAtPost: () => boolean) {
  vi.stubGlobal('document', { createElementNS: (_ns: string, tag: string) => new FakeDocEl(tag) });
  let now = FIXED_NOW;
  vi.spyOn(worldClock, 'now').mockImplementation(() => now);
  const raf = stubRaf();
  const content = loadContent();
  const save = freshSave(content);
  const scope = new SceneScope();
  const runtime = new SceneRuntime({
    sceneId: 'supermarket',
    sessionId: 'sess-market-staff-summon',
    scope,
    cameraBounds: { worldMinX: 0, worldMaxX: MARKET_WORLD_W, worldMinY: 0, worldMaxY: MARKET_WORLD_H, cameraAxes: 'xy', viewH: 360, defaultViewW: 518 },
  });
  const events: string[] = [];
  const sim = new MarketSimulation({
    runtime,
    content,
    gateProvider: NO_GATE,
    arrival: { point: { ...MARKET_ANCHORS.playerSpawn }, petPoint: { ...MARKET_ANCHORS.petSpawn }, facing: 'right' },
    playerArt: { look: { appearance: save.profile.appearance, outfit: save.profile.outfit } },
    pet: null,
    keepStaffAtPost: keepAtPost,
    cb: {
      onStaffAtPost: () => void events.push('atPost'),
      onStaffUnavailable: () => void events.push('unavailable'),
    },
  });
  runtime.enter();
  worldNpcs.prewarm([bossId]);
  const atPost = (): ViewLike => ({ x: bossStand.x, y: bossStand.y, walking: false, placement: { kind: 'act', leg: { kind: 'act', at: { anchorId: bossPost } } } });
  let view: ViewLike = atPost();
  const layer = (sim as unknown as { npcLayer: { viewOf: (id: string) => ViewLike | null } }).npcLayer;
  const realViewOf = layer.viewOf.bind(layer);
  layer.viewOf = (id: string) => (id === bossId ? view : realViewOf(id));
  return {
    sim,
    events,
    setView: (next: ViewLike) => { view = next; },
    atPost,
    /** 推进 sim 的 tick：墙上时钟跟着走这一步的时长（召回的留岗计时按它算） */
    tick: (dtMs: number) => {
      now += dtMs;
      (sim as unknown as { tick: (dt: number) => void }).tick(dtMs);
    },
    dispose: () => {
      worldNpcs.endLease(bossId);
      scope.dispose();
      raf.restore();
    },
  };
}

describe('超市职员召回：到岗以后被挤开', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('召回仍要她留在岗位上：续一段同一条租约走回岗位，回到岗位再发一次 onStaffAtPost', () => {
    const ctx = setup(() => true);
    try {
      // 1) 召回时她已经在岗位上：这一次召回当场到岗
      ctx.sim.summonStaffToPost(bossId, bossPost);
      const first = worldNpcs.leaseHandle(bossId);
      expect(first).not.toBeNull();
      ctx.tick(16);
      expect(ctx.events).toEqual(['atPost']);

      // 2) 被路人挤开：不在岗位上，也没有在走
      ctx.setView({ ...ctx.atPost(), x: bossStand.x + 35, y: bossStand.y + 25 });
      ctx.tick(300);
      expect(worldNpcs.leaseHandle(bossId)?.serial, '刚被挤开、还在让路的那一会儿不急着续').toBe(first?.serial);
      ctx.tick(400);
      const turned = worldNpcs.leaseHandle(bossId);
      expect(turned?.serial, '续成了回岗位的那一段（同一笔租约、新的 serial）').not.toBe(first?.serial);

      // 3) 走回岗位的路上还不算到岗；到了才和第一次一样通知场景
      ctx.setView({ ...ctx.atPost(), x: bossStand.x + 12, y: bossStand.y + 8, walking: true });
      ctx.tick(16);
      expect(ctx.events).toEqual(['atPost']);
      ctx.setView(ctx.atPost());
      ctx.tick(16);
      expect(ctx.events).toEqual(['atPost', 'atPost']);
      expect(worldNpcs.leaseHandle(bossId)?.serial, '召回仍在').toBe(turned?.serial);
    } finally {
      ctx.dispose();
    }
  });

  it('不要求留岗的召回：到岗后照旧 1.5 秒结束，中途被挤开也不会被叫回去', () => {
    const extend = vi.spyOn(worldNpcs, 'extendLease');
    const ctx = setup(() => false);
    try {
      ctx.sim.summonStaffToPost(bossId, bossPost);
      ctx.tick(16);
      expect(ctx.events).toEqual(['atPost']);
      ctx.setView({ ...ctx.atPost(), x: bossStand.x + 35, y: bossStand.y + 25 });
      ctx.tick(1600);
      expect(extend).not.toHaveBeenCalled();
      expect(ctx.events).toEqual(['atPost']);
      expect(worldNpcs.leaseHandle(bossId), '留岗期满，租约照常结束').toBeNull();
    } finally {
      ctx.dispose();
    }
  });
});
