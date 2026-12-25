import { describe, expect, it } from 'vitest';
import { isPixelWalkable } from '../../../src/core/home/roomNav';
import { canOccupy, collisionCounters } from '../../../src/core/scene/navigation/collision';
import { PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { registryFromManifest } from '../../../src/core/scene/entityAudit';
import { planApproachPath } from '../../../src/core/scene/navigation/spatialAnchors';
import {
  BANK_ANCHORS,
  BANK_EXCHANGE_PRESETS,
  BANK_MAP_ID,
  BANK_ZONES,
  advanceBankQueueToCall,
  bankEntityBuild,
  buildBankEntityNav,
  buildBankEntityRegistry,
  buildBankNavGrid,
  initialBankQueueState,
  issueBankTicket,
  markBankTicketMissed,
  markBankTicketServing,
  precheckBankWithdraw,
  recallMissedBankTicket,
  releaseBankTicket,
} from '../../../src/core/scene/bank/bankSceneDef';
import { BANK_ENTRY_ARRIVAL } from '../../../src/core/scene/mapRegistry';
import { entityAnchorPoint } from '../../../src/core/scene/navigation/worldAnchors';
import { findPath } from '../../../src/core/home/roomNav';
import { executeBankExchange, emptyCashBag, sumCash } from '../../../src/core/economy/currency';
import { consumePortalReturnTarget, setPortalReturnTarget, clearPortalReturnTarget } from '../../../src/core/scene/navigation/portalReturn';
import { BANK_ART_FOOT_OFFSET, renderBankBackgroundSVG, renderBankCountersFrontSVG } from '../../../src/renderers/bank/bankScene';

describe('57 号 Lane D：银行在实体上（一个玩家身位 / 注册表派生的导航 / 渲染只读一张表）', () => {
  it('玩家是 PLAYER_FOOTPRINT（半径 11）：取号机前 4 单位站不下，接近点站得下；长椅 / 柜台同理', () => {
    const registry = buildBankEntityRegistry();
    const colliders = registry.queryMapColliders(BANK_MAP_ID);
    expect(PLAYER_FOOTPRINT.radius).toBe(11);
    const kiosk = BANK_ANCHORS.ticketKiosk;
    // 取号机占地 y 226..246：站在它下方 4 单位（y=250）压进机器里，11 单位（y=257）才站得下
    expect(canOccupy({ x: kiosk.x, y: 250 }, PLAYER_FOOTPRINT, colliders)).toBe(false);
    expect(canOccupy({ x: kiosk.x, y: 257 }, PLAYER_FOOTPRINT, colliders)).toBe(true);
    for (const a of [BANK_ANCHORS.bench1, BANK_ANCHORS.bench2, BANK_ANCHORS.bench3, BANK_ANCHORS.counter1, BANK_ANCHORS.counter2]) {
      expect(canOccupy({ x: a.approachX, y: a.approachY }, PLAYER_FOOTPRINT, colliders), a.id).toBe(true);
    }
  });

  it('导航从注册表派生：布局粗格 18 只当外框，细格 10 按身位 11 膨胀；每个站位都在膨胀细格上、从入口走得过去；同版本不重建', () => {
    const registry = buildBankEntityRegistry();
    expect(buildBankNavGrid()).toBe(buildBankNavGrid());
    const before = collisionCounters.rasterRebuilds;
    const nav = buildBankEntityNav(registry);
    const built = collisionCounters.rasterRebuilds - before;
    expect(built).toBeGreaterThanOrEqual(1);
    expect(buildBankEntityNav(registry)).toBe(nav);
    expect(collisionCounters.rasterRebuilds - before).toBe(built);
    expect(nav.cellSize).toBe(10);
    expect(nav.geometryRevision).toBe(registry.geometryRevision(BANK_MAP_ID));
    for (const { instanceId, anchor } of registry.queryMapAnchors(BANK_MAP_ID, 'approach')) {
      expect(isPixelWalkable(nav.inflated, anchor.point.x, anchor.point.y), `${instanceId}#${anchor.id}`).toBe(true);
      const plan = planApproachPath(nav.inflated, BANK_ENTRY_ARRIVAL.point, [anchor.point]);
      expect(['path_found', 'already_in_range'], `${instanceId}#${anchor.id}: ${plan.status}`).toContain(plan.status);
    }
    // 门洞（portal 锚点）在墙面带里，不是站位；门内站位（approach）才是
    const doorApproach = entityAnchorPoint(registry, 'bank:entrance_door', 'approach')!;
    expect(doorApproach).toEqual({ x: BANK_ANCHORS.entranceDoor.approachX, y: BANK_ANCHORS.entranceDoor.approachY });
    expect(entityAnchorPoint(registry, 'bank:bench_1', 'seat_1')).toEqual({ x: 679, y: 246 });
    expect(entityAnchorPoint(registry, 'bank:bench_3', 'seat_1')).toEqual({ x: 899, y: 246 });
    expect(entityAnchorPoint(registry, 'bank:nope', 'approach')).toBeNull();
    // 版本变了才重建
    registry.registerInstance({ instanceId: 'bank:temp', defId: 'bank_ticket_kiosk', mapId: BANK_MAP_ID, transform: { x: 700, y: 320, rotation: 0, scaleX: 1, scaleY: 1 } });
    expect(buildBankEntityNav(registry)).not.toBe(nav);
  });

  it('渲染只读 BANK_ANCHORS（+ 两个脚点偏移）：背景图和柜台前景的 translate 和表里的点一一对上，画面没挪', () => {
    const bg = renderBankBackgroundSVG('A02', 1);
    const A = BANK_ANCHORS;
    expect(bg).toContain(`class="bank-kiosk-art" transform="translate(${A.ticketKiosk.x} ${A.ticketKiosk.y + BANK_ART_FOOT_OFFSET.ticketKiosk})"`);
    expect(bg).toContain(`transform="translate(${A.bench1.x} ${A.bench1.y})"`);
    expect(bg).toContain(`transform="translate(${A.bench2.x} ${A.bench2.y})"`);
    expect(bg).toContain(`transform="translate(${A.bench3.x} ${A.bench3.y})"`);
    expect(bg).toContain(`transform="translate(${A.callScreen.x} ${A.callScreen.y})"`);
    expect(bg).toContain(`transform="translate(${A.entranceDoor.x} ${A.entranceDoor.y})"`);
    expect(bg).toContain(`transform="translate(${A.exitDoor.x} ${A.exitDoor.y})"`);
    expect(BANK_ART_FOOT_OFFSET).toEqual({ ticketKiosk: 6, counter: 4 });
    const front = renderBankCountersFrontSVG(1);
    expect(front).toContain(`transform="translate(${A.counter1.x} ${A.counter1.y + BANK_ART_FOOT_OFFSET.counter})"`);
    expect(front).toContain(`transform="translate(${A.counter2.x} ${A.counter2.y + BANK_ART_FOOT_OFFSET.counter})"`);
    // 清单进程内只算一次，注册表和独立装配一致
    expect(bankEntityBuild()).toBe(bankEntityBuild());
    expect(registryFromManifest(bankEntityBuild()).queryMapColliders(BANK_MAP_ID)).toHaveLength(buildBankEntityRegistry().queryMapColliders(BANK_MAP_ID).length);
  });
});

describe('Doc 37 M5-M6: 星光银行场景定义、取号前置存单检查与等额兑换配方', () => {
  it('星光银行 5 个线性分区全部带图标、英文、中文与语音 ID，可行走网格支持入口到出口连续寻路', () => {
    expect(BANK_ZONES.map((z) => z.id)).toEqual(['entrance', 'ticket', 'waiting', 'counters', 'exit']);
    for (const z of BANK_ZONES) {
      expect(z.icon.length).toBeGreaterThan(0);
      expect(z.en.length).toBeGreaterThan(0);
      expect(z.zh.length).toBeGreaterThan(0);
      expect(z.speechId).toBeTruthy();
    }
    const grid = buildBankNavGrid();
    const path = findPath(
      grid,
      { x: BANK_ANCHORS.entranceDoor.approachX, y: BANK_ANCHORS.entranceDoor.approachY },
      { x: BANK_ANCHORS.exitDoor.approachX, y: BANK_ANCHORS.exitDoor.approachY },
    );
    expect(path.length).toBeGreaterThanOrEqual(1);
    expect(Math.round(path[path.length - 1].x)).toBe(BANK_ANCHORS.exitDoor.approachX);
    // 绕过取号机底座障碍物应产生多段绕行路径
    const detour = findPath(grid, { x: 420, y: 224 }, { x: 540, y: 224 });
    expect(detour.length).toBeGreaterThanOrEqual(2);
    const svg = renderBankBackgroundSVG('A02', 1);
    expect(svg).toContain('STARLIGHT BANK');
    expect(svg).toContain('A02 → #1');
  });

  it('P1 补充项 #5：取号选「取款」前置检查存单位置（存单在家时立刻温柔提示，仍允许查账和领息）', () => {
    const atHome = precheckBankWithdraw([], ['rec_home_1']);
    expect(atHome.status).toBe('receipts_at_home');
    if (atHome.status !== 'ok') {
      expect(atHome.messageEn).toContain('piggy bank at home');
      expect(atHome.canCheckBalanceOrInterest).toBe(true);
    }

    const none = precheckBankWithdraw([], []);
    expect(none.status).toBe('no_receipts');

    const ready = precheckBankWithdraw(['rec_wallet_1'], []);
    expect(ready.status).toBe('ok');
    if (ready.status === 'ok') expect(ready.walletReceiptCount).toBe(1);
  });

  it('排队叫号状态机支持取号 → 1 位短等候 → 叫号 → 过号重叫 → 柜台办理 → 离场释放', () => {
    let q = initialBankQueueState();
    q = issueBankTicket(q, 'exchange', 1000);
    expect(q.status).toBe('waiting');
    expect(q.ticketCode).toBe('A02');
    expect(q.aheadCount).toBe(1);
    expect(q.counterNo).toBe(1);

    q = advanceBankQueueToCall(q);
    expect(q.status).toBe('called');
    expect(q.aheadCount).toBe(0);
    expect(q.nowServingCode).toBe('A02');

    q = markBankTicketMissed(q);
    expect(q.status).toBe('missed');

    q = recallMissedBankTicket(q);
    expect(q.status).toBe('called');

    q = markBankTicketServing(q);
    expect(q.status).toBe('serving');

    q = releaseBankTicket(q);
    expect(q.status).toBe('idle');
  });

  it('全部儿童快捷等额兑换配方金额 100% 严格守恒且可合法执行', () => {
    expect(BANK_EXCHANGE_PRESETS.length).toBeGreaterThanOrEqual(10);
    for (const preset of BANK_EXCHANGE_PRESETS) {
      expect(sumCash(preset.give)).toBe(sumCash(preset.receive));
      expect(sumCash(preset.give)).toBeGreaterThan(0);
      const richWallet = { ...emptyCashBag(), ...preset.give };
      const res = executeBankExchange(richWallet, preset.give, preset.receive, 'starter', 0);
      expect(res.ok, preset.id).toBe(true);
      if (res.ok) expect(sumCash(res.nextWallet)).toBe(sumCash(richWallet));
    }
  });

  it('门户成对返回记录支持进入建筑后退回原建筑门前坐标', () => {
    clearPortalReturnTarget();
    setPortalReturnTarget({ returnScene: 'town', buildingId: 'bank', x: 1185, y: 650, zoneId: 'civic_plaza' });
    expect(consumePortalReturnTarget('home')).toBeNull();
    const got = consumePortalReturnTarget('town');
    expect(got).toEqual({ returnScene: 'town', buildingId: 'bank', x: 1185, y: 650, zoneId: 'civic_plaza' });
    expect(consumePortalReturnTarget('town')).toBeNull();
  });
});
