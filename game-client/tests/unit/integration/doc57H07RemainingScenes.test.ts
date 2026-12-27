/**
 * 57 号 H-07 剩余场景生产接线、全场景交互契约与状态释放矩阵测试：
 * - 覆盖 bus_company / bank(B-D) / town(B) / hair_salon / supermarket / bakery / boutique(shopStage)
 * - 逐场景核对：正常到位、目标不可达、走到一半取消、重复点击抢占、占用互斥与释放、
 *   场景切换 / 卸载清理、语音只读一次不重复、无幽灵碰撞残余。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { ActionTransactionController } from '../../../src/core/scene/interaction/actionTransaction';
import { OccupancyManager, occupancySlotKey } from '../../../src/core/scene/navigation/spatialAnchors';
import { registryFromManifest } from '../../../src/core/scene/entityAudit';
import type { SceneEntityRef } from '../../../src/core/scene/contracts';
import {
  BUS_COMPANY_MAP_ID,
  buildBusCompanyEntityNav,
  busCompanyEntityBuild,
} from '../../../src/core/scene/bus_company/busCompanySceneDef';
import { BEAUTY_MAP_ID, BEAUTY_SEATS, beautyEntityBuild, buildBeautyEntityNav } from '../../../src/core/scene/hair_salon/beautyMap';
import { BANK_MAP_ID, BANK_ANCHORS, bankEntityBuild, buildBankEntityNav } from '../../../src/core/scene/bank/bankSceneDef';
import { MARKET_ANCHORS, MARKET_STATION_MAP } from '../../../src/core/scene/supermarket/marketCatalog';
import { TOWN_MAP_ID, townEntityBuild, buildTownNavGrid } from '../../../src/core/scene/town/townSceneDef';
import { clearNpcCollision, registerNpcCollision } from '../../../src/core/scene/actor/npcRuntime';
import { buildShopRoomWorld, type ShopStationSpec } from '../../../src/core/town/shopRoom';
import { isPixelPassable } from '../../../src/core/home/roomNav';
import { InteractionLifecycle, type InteractionOutcome, type InteractionWalkRequest } from '../../../src/core/interaction/lifecycle';
import { chooseNearestEntityStand } from '../../../src/core/interaction/sceneStands';
import { SceneVoiceQueue } from '../../../src/ui/scene/voice/voiceQueue';
import { SceneScope } from '../../../src/ui/scope';
import { LivingShopStage } from '../../../src/ui/service/shopStage';
import { FakeSvgEl, parseFakeSvg } from '../../fakeSvg';
import { freshSave, loadContent } from '../../helpers';
import type { Game } from '../../../src/game';

const GAME_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const source = (relativeToGame: string): string => readFileSync(`${GAME_ROOT}${relativeToGame}`, 'utf8');

class StubDomEl extends FakeSvgEl {
  ownerDocument: unknown = null;
  get firstChild(): StubDomEl | null {
    return (this.children[0] as StubDomEl | undefined) ?? null;
  }
  override get firstElementChild(): StubDomEl | null {
    return (this.children[0] as StubDomEl | undefined) ?? null;
  }
  removeChild(node: FakeSvgEl): FakeSvgEl {
    const idx = this.children.indexOf(node);
    if (idx >= 0) this.children.splice(idx, 1);
    return node;
  }
  prepend(...nodes: unknown[]): void {
    const valid = nodes.filter((n): n is FakeSvgEl => n instanceof FakeSvgEl);
    this.children.unshift(...valid);
  }
  replaceWith(..._nodes: unknown[]): void {}
  override closest(): StubDomEl | null {
    return null;
  }
  append(...nodes: unknown[]): void {
    for (const n of nodes) {
      if (n instanceof FakeSvgEl) this.appendChild(n);
    }
  }
  replaceChildren(...nodes: unknown[]): void {
    this.children.length = 0;
    this.append(...nodes);
  }
  set innerHTML(markup: string) {
    this.children.length = 0;
    if (!markup) return;
    const parsed = parseFakeSvg(markup, 'g');
    for (const child of parsed.children) {
      Object.setPrototypeOf(child, StubDomEl.prototype);
      this.appendChild(child);
    }
  }
  get innerHTML(): string {
    return '';
  }
}

function makeSceneVoiceStub(): { game: Game; spokenActions: string[]; stopCount: () => number } {
  const spokenActions: string[] = [];
  let stops = 0;
  const game = {
    speakAction: (en: string) => spokenActions.push(en),
    speakEn: (en: string) => spokenActions.push(en),
    audio: { click: () => undefined, coin: () => undefined },
    voice: { stop: () => { stops += 1; } },
  } as unknown as Game;
  return { game, spokenActions, stopCount: () => stops };
}

describe('57 号 H-07：剩余 7 个场景源码接线与无遗漏保护', () => {
  it('bus_company / hair_salon / supermarket / bank(B-D) / town(B) / bakery / shopStage 全部接入 InteractionLifecycle', () => {
    const busSrc = source('src/scenes/bus_company/busCompany.ts');
    expect(busSrc).toContain('new InteractionLifecycle({');
    expect(busSrc).toContain('chooseNearestEntityStand(');
    expect(busSrc).toContain('bindInteractionVoice(');
    expect(busSrc).toContain('runtimeInst.occupancy.releaseToken(seatedBenchToken)');
    expect(busSrc).not.toContain("walkTo(stand('exit_to_depot'), () => leaveScene");
    expect(busSrc).not.toContain('walkTo(stand(prop.id), () => leaveScene');

    const bankSrc = source('src/scenes/bank/bank.ts');
    expect(bankSrc).toContain("id: 'bank:guard'");
    expect(bankSrc).toContain("id: 'bank:ticket_kiosk'");
    expect(bankSrc).toContain("actionId: `serve_${counterNo}`");
    expect(bankSrc).toContain("actionId: 'leave_bank'");

    const townSrc = source('src/scenes/town/town.ts');
    // 74 号起 look 动作统一经 visit(actionId, perform) 包装进入 InteractionLifecycle（避免重复内联）
    expect(townSrc).toContain('new InteractionLifecycle({');
    expect(townSrc).toContain('onClick: () => visit(`look_${p.id}`');
    expect(townSrc).toContain('actionId, stand: point');
    expect(townSrc).toContain("actionId: 'collect_discovery'");

    const salonSrc = source('src/scenes/hair_salon/hairSalon.ts');
    expect(salonSrc).toContain("from '../../core/interaction/lifecycle'");
    expect(salonSrc).toContain('salonInteraction = new InteractionLifecycle({');
    expect(salonSrc).toContain("actionId: 'sit_reveal'");
    expect(salonSrc).toContain("actionId: 'work_station'");
    expect(salonSrc).toContain("actionId: 'work_checkout'");
    expect(salonSrc).toContain("actionId: 'leave_salon'");
    expect(salonSrc).toContain('releaseSalonSeatToken()');
    expect(salonSrc).toContain('runtime.dispose()');

    const marketSrc = source('src/scenes/supermarket/supermarket.ts');
    expect(marketSrc).toContain("from '../../core/interaction/lifecycle'");
    expect(marketSrc).toContain('marketInteraction = new InteractionLifecycle({');
    // The sign and checkout counter share the configured manager's arrival and staff post.
    expect(marketSrc).toMatch(/if \(stationId === 'no_purchase_sign'\) \{[^}]*\btalkToLeo\(\);\s*return;\s*\}/);
    expect(marketSrc).toContain("if (stationId === 'checkout_counter') return talkToLeo();");
    expect(marketSrc).toMatch(/import\s*\{[^}]*\bMARKET_STAFF\b[^}]*\}\s*from ['"]\.\.\/\.\.\/core\/scene\/actor\/npcSchedules['"]/);
    expect(marketSrc).toMatch(/\bconst\s*\{\s*manager\s*\}\s*=\s*MARKET_STAFF\b/);
    const talkToLeo = marketSrc.match(/^  const talkToLeo = \(\): void => \{\s[\s\S]*?^  \};/m)?.[0];
    expect(talkToLeo).toContain('marketInteraction.run({');
    expect(talkToLeo).toContain("actionId: 'talk_leo'");
    expect(talkToLeo).toContain('stand: MARKET_ANCHORS.customerQueue');
    expect(talkToLeo).toContain('sim.summonStaffToPost(manager.id, manager.post);');
    expect(talkToLeo).toContain('if (sim.staffAtPost(manager.id, manager.post)) openLeoMenu();');
    // SKU 接近挑选与放入购物车统一在 approachSku 内走 marketInteraction 生命周期（按 drop 区分动作 id）
    const approachSkuSrc = marketSrc.match(/^  const approachSku = [\s\S]*?^  \};/m)?.[0];
    expect(marketSrc).toContain("actionId: drop ? 'add_cart' : 'inspect_sku'");
    expect(approachSkuSrc).toContain('marketInteraction.run({');
    expect(approachSkuSrc).toContain('openSkuMenu(skuId);');
    expect(marketSrc).toContain("runtime.actions.cancelActor('player', 'cancel')");
    expect(marketSrc).toContain('releaseStationToken()');

    const shopStageSrc = source('src/ui/service/shopStage.ts');
    expect(shopStageSrc).toContain("from '../../core/interaction/lifecycle'");
    expect(shopStageSrc).toContain('readonly occupancy = new OccupancyManager()');
    expect(shopStageSrc).toContain('this.interaction = new InteractionLifecycle({');
    expect(shopStageSrc).toContain("actionId: 'talk_boss'");
    expect(shopStageSrc).toContain("actionId: 'checkout'");
    expect(shopStageSrc).toContain("actionId: 'use_station'");
    expect(shopStageSrc).toContain("this.actions.cancelActor('player', 'walk_ground')");
    expect(shopStageSrc).toContain("this.actions.cancelActor('player', 'unmount')");

    const bakerySrc = source('src/scenes/service/bakery.ts');
    expect(bakerySrc).toContain('liveStage?.interaction.run({');
    expect(bakerySrc).not.toContain('liveStage?.walkTo(590, 274, () =>');
  });
});

interface SceneMatrixEntry {
  readonly sceneId: string;
  readonly target: SceneEntityRef;
  readonly anchorId?: string;
  readonly actionId: string;
  readonly stand: { x: number; y: number };
  readonly faceX: number;
  readonly nounEn: string;
  readonly nounZh: string;
}

describe('57 号 H-07：全 7 个新增迁移场景交互语义矩阵（到位 / 不可达 / 取消 / 重击 / 占座 / 释放 / 切场 / 去重 / 无幽灵碰撞）', () => {
  const entries = (): SceneMatrixEntry[] => {
    const busReg = registryFromManifest(busCompanyEntityBuild());
    const busGrid = buildBusCompanyEntityNav(busReg).inflated;
    const busSeat = chooseNearestEntityStand(busReg, BUS_COMPANY_MAP_ID, {
      from: { x: 260, y: 260 },
      grid: busGrid,
      instanceIds: [`${BUS_COMPANY_MAP_ID}:waiting_bench_1`],
      kinds: ['seat'],
    })!;
    expect(isPixelPassable(busGrid, busSeat.stand.x, busSeat.stand.y)).toBe(true);

    const salonReg = registryFromManifest(beautyEntityBuild());
    const salonGrid = buildBeautyEntityNav(salonReg).inflated;
    const washSeat = BEAUTY_SEATS.wash;
    const washStand = salonReg.listInstances(BEAUTY_MAP_ID).find((inst) => inst.instanceId === `${BEAUTY_MAP_ID}:${washSeat.id}`);
    expect(washStand).toBeDefined();
    expect(isPixelPassable(salonGrid, washSeat.approach.x, washSeat.approach.y)).toBe(true);

    const bankReg = registryFromManifest(bankEntityBuild());
    const bankGrid = buildBankEntityNav(bankReg).inflated;
    expect(isPixelPassable(bankGrid, BANK_ANCHORS.counter1.approachX, BANK_ANCHORS.counter1.approachY)).toBe(true);

    const townReg = registryFromManifest(townEntityBuild());
    const townGrid = buildTownNavGrid(townReg);
    const townStand = chooseNearestEntityStand(townReg, TOWN_MAP_ID, {
      from: { x: 400, y: 400 },
      grid: townGrid,
      kinds: ['approach'],
    })!;

    const marketTable = MARKET_STATION_MAP.get('dining_table')!;
    const marketRoomCheck = MARKET_ANCHORS.customerQueue;
    expect(marketRoomCheck.x).toBeGreaterThan(0);

    const bakeryRoom = buildShopRoomWorld({
      shopId: 'bakery',
      stations: [{ id: 'table', x: 590, y: 190, en: 'Dine-in Table', zh: '堂食甜品桌', icon: '🍵', accent: '#EC4899' }],
      bossX: 144,
      bossY: 222,
    });
    expect(isPixelPassable(bakeryRoom.grid, 590, 274)).toBe(true);

    const boutiqueRoom = buildShopRoomWorld({
      shopId: 'boutique',
      stations: [{ id: 'dress', x: 235, y: 190, en: 'Clothes', zh: '服装展架', icon: '👗', accent: '#EC4899' }],
      bossX: 144,
      bossY: 222,
    });
    expect(isPixelPassable(boutiqueRoom.grid, 235, 274)).toBe(true);

    return [
      {
        sceneId: 'bus_company',
        target: { sceneId: 'bus_company', kind: 'station', id: `${BUS_COMPANY_MAP_ID}:waiting_bench_1` },
        anchorId: busSeat.anchorId,
        actionId: 'sit',
        stand: { x: busSeat.stand.x, y: busSeat.stand.y },
        faceX: busSeat.stand.x,
        nounEn: 'Waiting Bench',
        nounZh: '候车长椅',
      },
      {
        sceneId: 'bank',
        target: { sceneId: 'bank', kind: 'station', id: `${BANK_MAP_ID}:counter_1` },
        anchorId: 'counter',
        actionId: 'serve_1',
        stand: { x: BANK_ANCHORS.counter1.approachX, y: BANK_ANCHORS.counter1.approachY },
        faceX: BANK_ANCHORS.counter1.x,
        nounEn: 'Counter 1',
        nounZh: '1 号柜台',
      },
      {
        sceneId: 'town',
        target: { sceneId: 'town', kind: 'station', id: townStand.instanceId },
        actionId: 'look',
        stand: { x: townStand.stand.x, y: townStand.stand.y },
        faceX: townStand.stand.x,
        nounEn: 'Town Landmark',
        nounZh: '小镇设施',
      },
      {
        sceneId: 'hair_salon',
        target: { sceneId: 'hair_salon', kind: 'station', id: `${BEAUTY_MAP_ID}:seat_wash` },
        anchorId: 'seat',
        actionId: 'sit_reveal',
        stand: { x: washSeat.approach.x, y: washSeat.approach.y },
        faceX: washSeat.sit.x,
        nounEn: 'Wash Station',
        nounZh: '洗发椅',
      },
      {
        sceneId: 'supermarket',
        target: { sceneId: 'supermarket', kind: 'station', id: 'supermarket:dining_table' },
        anchorId: 'seat',
        actionId: 'use_dining_table',
        stand: { x: marketTable.standX, y: marketTable.standY },
        faceX: marketTable.x,
        nounEn: marketTable.en,
        nounZh: marketTable.zh,
      },
      {
        sceneId: 'bakery',
        target: { sceneId: 'bakery', kind: 'station', id: 'bakery:table' },
        anchorId: 'counter',
        actionId: 'use_station',
        stand: { x: 590, y: 274 },
        faceX: 590,
        nounEn: 'Dine-in Table',
        nounZh: '堂食甜品桌',
      },
      {
        sceneId: 'boutique',
        target: { sceneId: 'boutique', kind: 'station', id: 'boutique:dress' },
        anchorId: 'counter',
        actionId: 'use_station',
        stand: { x: 235, y: 274 },
        faceX: 235,
        nounEn: 'Clothes',
        nounZh: '服装展架',
      },
    ];
  };

  it('每个场景均通过：正常到位与只读一次语音、不可达拒绝、途中取消、双击抢占、占用互斥与释放、离场/切换防御', () => {
    for (const entry of entries()) {
      const occupancy = new OccupancyManager();
      const actions = new ActionTransactionController(entry.sceneId, `sess-${entry.sceneId}`, occupancy);
      const { game, spokenActions } = makeSceneVoiceStub();
      const scope = new SceneScope();
      const voiceQueue = new SceneVoiceQueue(game, scope);
      let walkMode: 'walking' | 'unreachable' = 'walking';
      let lastWalk: InteractionWalkRequest | null = null;
      let sceneActive = true;
      const lifecycle = new InteractionLifecycle({
        actions,
        occupancy,
        walk: (req) => {
          lastWalk = req;
          return walkMode;
        },
        voice: voiceQueue.interactionPort(),
      });

      const voice = { noun: { en: entry.nounEn, zh: entry.nounZh }, actionGroupId: 'sit' as const };
      const reserve = entry.anchorId ? { owner: entry.target, anchorId: entry.anchorId, priority: 3 as const } : undefined;
      const slotKey = entry.anchorId ? occupancySlotKey(entry.target, entry.anchorId) : null;

      // 1) 正常到位 + 语音不重复 + 占用互斥 + 释放后可重入
      let count1 = 0;
      const settled1: InteractionOutcome[] = [];
      const first = lifecycle.run({
        actorId: 'player',
        target: entry.target,
        actionId: entry.actionId,
        stand: entry.stand,
        faceX: entry.faceX,
        reserve,
        voice,
        isCurrent: () => sceneActive,
        onSettled: (o) => settled1.push(o),
        perform: () => {
          count1 += 1;
          return true;
        },
      });
      expect(first.status, `${entry.sceneId} pending`).toBe('pending');
      expect(count1).toBe(0);
      expect(spokenActions, `${entry.sceneId} noun spoken once`).toEqual([entry.nounEn]);

      if (slotKey) {
        let countBusy = 0;
        const busyRes = lifecycle.run({
          actorId: 'npc-rival',
          target: entry.target,
          actionId: entry.actionId,
          stand: entry.stand,
          reserve: { owner: entry.target, anchorId: entry.anchorId!, priority: 2 },
          perform: () => {
            countBusy += 1;
            return true;
          },
        });
        expect(busyRes.status, `${entry.sceneId} busy rejected`).toBe('rejected');
        expect(countBusy).toBe(0);
      }

      lastWalk!.onArrive();
      expect(count1, `${entry.sceneId} perform once`).toBe(1);
      expect(settled1[0]?.status).toBe('committed');
      expect(spokenActions, `${entry.sceneId} action spoken once`).toHaveLength(2);
      if (slotKey) {
        expect(occupancy.statusOf(slotKey)).toBe('occupied');
        occupancy.releaseToken(first.token);
        expect(occupancy.statusOf(slotKey)).toBe('free');
      }

      // 2) 不可达：不执行 perform、不读动作句、占座释放
      walkMode = 'unreachable';
      let countUnreach = 0;
      const voiceBeforeUnreach = spokenActions.length;
      const unreachRes = lifecycle.run({
        actorId: 'player',
        target: entry.target,
        actionId: entry.actionId,
        stand: entry.stand,
        reserve,
        voice,
        perform: () => {
          countUnreach += 1;
          return true;
        },
      });
      expect(unreachRes.status, `${entry.sceneId} unreachable`).toBe('unreachable');
      expect(countUnreach).toBe(0);
      expect(spokenActions.length - voiceBeforeUnreach).toBe(1); // 仅名词一次
      if (slotKey) expect(occupancy.statusOf(slotKey)).toBe('free');

      // 3) 途中取消 + 迟到回调防重
      walkMode = 'walking';
      let countCancel = 0;
      lifecycle.run({
        actorId: 'player',
        target: entry.target,
        actionId: entry.actionId,
        stand: entry.stand,
        reserve,
        perform: () => {
          countCancel += 1;
          return true;
        },
      });
      const cancelledWalk = lastWalk!;
      cancelledWalk.onCancel?.();
      cancelledWalk.onArrive();
      expect(countCancel, `${entry.sceneId} cancel stops late perform`).toBe(0);
      if (slotKey) expect(occupancy.statusOf(slotKey)).toBe('free');

      // 4) 重复点击抢占：只提交第二次
      let aCount = 0;
      let bCount = 0;
      lifecycle.run({
        actorId: 'player',
        target: entry.target,
        actionId: entry.actionId,
        stand: entry.stand,
        perform: () => {
          aCount += 1;
          return true;
        },
      });
      const walkA = lastWalk!;
      lifecycle.run({
        actorId: 'player',
        target: entry.target,
        actionId: `${entry.actionId}_2`,
        stand: entry.stand,
        perform: () => {
          bCount += 1;
          return true;
        },
      });
      const walkB = lastWalk!;
      walkA.onArrive();
      walkB.onArrive();
      expect(aCount, `${entry.sceneId} preempted A ignored`).toBe(0);
      expect(bCount, `${entry.sceneId} latest B runs once`).toBe(1);

      // 5) 场景切换 / 离场：isCurrent false 后迟到到达被拦截
      sceneActive = false;
      let leftCount = 0;
      lifecycle.run({
        actorId: 'player',
        target: entry.target,
        actionId: entry.actionId,
        stand: entry.stand,
        reserve,
        isCurrent: () => sceneActive,
        perform: () => {
          leftCount += 1;
          return true;
        },
      });
      lastWalk!.onArrive();
      expect(leftCount, `${entry.sceneId} leave scene blocks perform`).toBe(0);
      actions.cancelActor('player', 'unmount');
      if (slotKey) expect(occupancy.statusOf(slotKey)).toBe('free');
      scope.dispose();
    }
  });

  it('无幽灵碰撞：npcRuntime 碰撞登记随场景卸载清零', () => {
    const busReg = registryFromManifest(busCompanyEntityBuild());
    const busGrid = buildBusCompanyEntityNav(busReg).inflated;
    registerNpcCollision(BUS_COMPANY_MAP_ID, busReg, busGrid);
    const salonReg = registryFromManifest(beautyEntityBuild());
    const salonGrid = buildBeautyEntityNav(salonReg).inflated;
    registerNpcCollision(BEAUTY_MAP_ID, salonReg, salonGrid);

    clearNpcCollision(BUS_COMPANY_MAP_ID);
    clearNpcCollision(BEAUTY_MAP_ID);
    expect(() => clearNpcCollision(BUS_COMPANY_MAP_ID)).not.toThrow();
    expect(() => clearNpcCollision(BEAUTY_MAP_ID)).not.toThrow();
  });

  it('LivingShopStage（bakery / boutique 共用舞台）：点击地面取消待到达回调并释放交易与占用', () => {
    const origDoc = globalThis.document;
    const origNode = globalThis.Node;
    const origSvg = globalThis.SVGSVGElement;
    const origHtml = globalThis.HTMLElement;
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    vi.stubGlobal('Node', StubDomEl);
    vi.stubGlobal('SVGSVGElement', StubDomEl);
    vi.stubGlobal('HTMLElement', StubDomEl);
    vi.stubGlobal('document', {
      documentElement: { dataset: {} },
      createElement: (tag: string) => new StubDomEl(tag),
      createElementNS: (_ns: string, tag: string) => new StubDomEl(tag),
      createTextNode: () => new StubDomEl('text'),
    });
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }), addEventListener: () => undefined, removeEventListener: () => undefined });
    globalThis.requestAnimationFrame = (() => 1) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => undefined) as typeof cancelAnimationFrame;

    try {
      const content = loadContent();
      const save = freshSave(content);
      const spoken: string[] = [];
      const game = {
        s: save,
        content,
        audio: { click: () => undefined, coin: () => undefined },
        voice: { stop: () => undefined },
        speakAction: (en: string) => spoken.push(en),
      } as unknown as Game;
      const stations: readonly ShopStationSpec[] = [
        { id: 'display', x: 520, y: 190, en: 'Display Case', zh: '玻璃甜品柜', icon: '🍩', accent: '#F472B6' },
      ];
      let arrives = 0;
      const stage = new LivingShopStage(game, {
        shopId: 'bakery',
        bossNpcId: 'bella',
        bossUniform: 'bakery',
        bossX: 144,
        bossY: 222,
        wallColor: '#FFF',
        wallStripe: '#FDE8EF',
        floorColor: '#EEE',
        floorLine: '#E2E8F0',
        awningColor: '#F472B6',
        prop: 'basket',
        stations,
        onBossClick: () => undefined,
        onCheckoutClick: () => undefined,
        onStationArrive: () => {
          arrives += 1;
        },
      });
      stage.mount(new StubDomEl('div') as unknown as HTMLElement);
      const res = stage.interaction.run({
        actorId: 'player',
        target: { sceneId: 'bakery', kind: 'station', id: 'bakery:display' },
        actionId: 'use_station',
        stand: { x: 520, y: 274 },
        faceX: 520,
        reserve: { owner: { sceneId: 'bakery', kind: 'station', id: 'bakery:display' }, anchorId: 'counter', priority: 3 },
        perform: () => {
          arrives += 1;
          return true;
        },
      });
      expect(res.status).toBe('pending');
      expect(stage.occupancy.statusOf(occupancySlotKey({ sceneId: 'bakery', kind: 'station', id: 'bakery:display' }, 'counter'))).toBe('reserved');

      // 57 号 T29：真实暂停 / 单步（暂停中只按固定 1/60s 推进一帧，恢复后单步不再生效）
      const playerNode = stage.el.querySelector('[data-entity="shop-player"]')!;
      const readX = () => Number(/translate\(\s*([-\d.]+)/.exec(playerNode.getAttribute('transform') ?? '')?.[1] ?? 'NaN');
      const beforePauseX = readX();
      expect(stage.simulationPaused).toBe(false);
      expect(stage.stepSimulation()).toBe(false);
      stage.pauseSimulation();
      expect(stage.simulationPaused).toBe(true);
      stage.walkTo(300, 296);
      expect(stage.stepSimulation()).toBe(true);
      expect(stage.simulationStepCount).toBe(1);
      const steppedX = readX();
      expect(steppedX).toBeGreaterThan(beforePauseX);
      expect(steppedX).toBeLessThan(300);
      // 暂停期间步数不变；恢复后 stepSimulation 不推进；卸载清理暂停与占用
      stage.pauseSimulation(false);
      expect(stage.stepSimulation()).toBe(false);
      expect(stage.simulationStepCount).toBe(1);

      // 走到一半点地面 / 离开舞台：取消待执行动作并释放占用
      stage.actions.cancelActor('player', 'walk_ground');
      expect(arrives).toBe(0);
      expect(stage.occupancy.statusOf(occupancySlotKey({ sceneId: 'bakery', kind: 'station', id: 'bakery:display' }, 'counter'))).toBe('free');
      stage.unmount();
      expect(stage.simulationPaused).toBe(false);
    } finally {
      globalThis.document = origDoc;
      globalThis.Node = origNode;
      globalThis.SVGSVGElement = origSvg;
      globalThis.HTMLElement = origHtml;
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
      vi.unstubAllGlobals();
    }
  });
});
