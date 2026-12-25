import { describe, expect, it } from 'vitest';
import {
  clientToDesignPoint,
  computeDesignViewport,
  DESIGN_CANVAS_H,
  DESIGN_CANVAS_W,
  designToClientPoint,
} from '../../../src/ui/interaction/designViewport';
import {
  auditPortalGraph,
  clearPortalTransition,
  consumePortalArrival,
  evaluateDirectedGate,
  HOME_ENTRY_ARRIVAL,
  preparePortalTransition,
  resolveBuildingFootprint,
  type DirectedGateDef,
} from '../../../src/core/scene/mapRegistry';
import { renderMapOverviewSVG } from '../../../src/ui/scene/navigation/mapOverview';

describe('Doc 38 M1 — DesignViewport 1180×820、成对双向门户、有向门禁与只读地图总览', () => {
  function assertRoundTrip(viewports: ReturnType<typeof computeDesignViewport>[]) {
    for (const m of viewports) {
      for (const pt of [
        { x: 0, y: 0 },
        { x: DESIGN_CANVAS_W / 2, y: DESIGN_CANVAS_H / 2 },
        { x: 1090, y: 760 },
      ]) {
        const c = designToClientPoint(pt.x, pt.y, m);
        const back = clientToDesignPoint(c.x, c.y, m);
        expect(Math.abs(back.x - pt.x)).toBeLessThan(0.5);
        expect(Math.abs(back.y - pt.y)).toBeLessThan(0.5);
      }
    }
  }

  it('T01: iPad 画布及旋转后的正逆坐标往返误差 < 1px', () => {
    const ipad = computeDesignViewport(1180, 820);
    expect(ipad.scale).toBeCloseTo(1, 5);
    expect(ipad.offsetX).toBe(0);
    expect(ipad.offsetY).toBe(0);
    assertRoundTrip([ipad, computeDesignViewport(820, 1180, { rotated90: true, vpOffsetTop: 12 })]);
  });

  it.skip('T01: PC 同画布等比居中与手机旋转后正逆坐标 @frozen-device', () => {
    const pc = computeDesignViewport(1920, 1080);
    expect(pc.scale).toBeCloseTo(1080 / 820, 4);
    expect(pc.offsetX).toBeGreaterThan(150);
    expect(pc.offsetY).toBeCloseTo(0, 3);
    assertRoundTrip([pc, computeDesignViewport(390, 844, { rotated90: true, vpOffsetTop: 12 })]);
  });

  it('T06/T07/T58: 四地图成对门户图 0 断链、入小屋必落玄关、跨角色清理不串门、超市体量显著大于住宅', () => {
    const audit = auditPortalGraph();
    expect(audit.ok).toBe(true);
    expect(audit.errors).toEqual([]);

    clearPortalTransition();
    const toHome = preparePortalTransition('char_a', 'town', 'town_to_home');
    expect(toHome?.zoneId).toBe('entryway');
    expect(toHome?.point).toEqual(HOME_ENTRY_ARRIVAL.point);

    // 跨角色 char_b 不得消费 char_a 的门户到达点
    expect(consumePortalArrival('char_b', 'home')).toBeNull();
    const arrived = consumePortalArrival('char_a', 'home');
    expect(arrived?.zoneId).toBe('entryway');

    // 超市退出必回到小镇超市出口门，绝不回小屋
    const exitMarket = preparePortalTransition('char_a', 'supermarket', 'market_exit_door');
    expect(exitMarket?.targetMapId).toBe('town');
    expect(exitMarket?.targetPortalId).toBe('town_to_supermarket_exit');

    // BuildingScaleResolver：超市外部体量显著大于住宅，银行大于住宅
    const homeFp = resolveBuildingFootprint({ interiorMapId: 'home' });
    const marketFp = resolveBuildingFootprint({ interiorMapId: 'supermarket' });
    const bankFp = resolveBuildingFootprint({ interiorMapId: 'bank' });
    expect(marketFp.width).toBeGreaterThan(homeFp.width * 1.6);
    expect(bankFp.width).toBeGreaterThan(homeFp.width * 1.15);
  });

  it('T37/T45 + 采纳建议 #4: 单向入口闸禁逆行、无车禁入、收银小门需许可、仓库/卫生间禁宠物并给门外等待位', () => {
    const oneWay: DirectedGateDef = {
      id: 'entry_gate',
      mapId: 'supermarket',
      kind: 'one_way_entry',
      axis: 'x',
      linePos: 260,
      spanMin: 600,
      spanMax: 840,
      allowedDir: 1,
    };
    // 无车禁止过入口闸
    expect(evaluateDirectedGate(oneWay, { x: 240, y: 720 }, { x: 280, y: 720 }, { actorKind: 'player', hasCart: false }).code).toBe('NEED_CART');
    // 有车正向通行
    expect(evaluateDirectedGate(oneWay, { x: 240, y: 720 }, { x: 280, y: 720 }, { actorKind: 'player', hasCart: true }).allowed).toBe(true);
    // 禁止逆向退出购物区
    expect(evaluateDirectedGate(oneWay, { x: 280, y: 720 }, { x: 240, y: 720 }, { actorKind: 'player', hasCart: true }).code).toBe('NO_REVERSE');

    const staffDoor: DirectedGateDef = {
      id: 'staff_door',
      mapId: 'supermarket',
      kind: 'staff_only',
      axis: 'y',
      linePos: 320,
      spanMin: 120,
      spanMax: 240,
      allowedDir: 0,
      blockPet: true,
      petWaitAnchor: { x: 180, y: 356 },
    };
    expect(evaluateDirectedGate(staffDoor, { x: 180, y: 340 }, { x: 180, y: 300 }, { actorKind: 'player', role: 'customer' }).code).toBe('STAFF_ONLY');
    expect(evaluateDirectedGate(staffDoor, { x: 180, y: 340 }, { x: 180, y: 300 }, { actorKind: 'player', role: 'employee' }).allowed).toBe(true);
    const petCheck = evaluateDirectedGate(staffDoor, { x: 180, y: 340 }, { x: 180, y: 300 }, { actorKind: 'pet' });
    expect(petCheck.allowed).toBe(false);
    expect(petCheck.code).toBe('PET_WAIT_OUTSIDE');
    expect(petCheck.petWaitAnchor).toEqual({ x: 180, y: 356 });
  });

  it('T04: 全局只读 MapOverview 直接由世界坐标渲染玩家真实标记，无传送交互', () => {
    const svg = renderMapOverviewSVG({
      mapId: 'home',
      titleEn: 'My Secret House',
      titleZh: '秘密小屋',
      worldBounds: { minX: -480, minY: 0, maxX: 800, maxY: 360 },
      zones: [{ id: 'entryway', en: 'Entryway', zh: '玄关', icon: '🚪', x: 400, y: 0, w: 200, h: 360 }],
      playerPos: { x: 526, y: 286 },
      cameraRect: { x: 320, y: 0, w: 480, h: 360 },
    });
    expect(svg).toContain('data-mo-player="true"');
    expect(svg).toContain('data-player-x="526"');
    expect(svg).toContain('Entryway');
  });
});
