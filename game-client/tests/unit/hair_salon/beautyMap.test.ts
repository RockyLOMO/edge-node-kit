/**
 * 52 号 T05 / T15 / T16 / T17 / T20：星光美容院第 6 号物理地图、宠物等候垫、营业时间、Anna 单一在岗与 R02 NPC 外观投影（含午夜妆容过期）。
 */
import { describe, expect, it } from 'vitest';
import { isShopOpenAt, SHOP_HOURS } from '../../../../shared/clock/worldSchedule';
import { isPixelWalkable } from '../../../src/core/home/roomNav';
import { PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { canOccupy } from '../../../src/core/scene/navigation/collision';
import { registryFromManifest } from '../../../src/core/scene/entityAudit';
import { planApproachPath } from '../../../src/core/scene/navigation/spatialAnchors';
import { BEAUTY_SEAT_ANCHORS, entityAnchorPoint } from '../../../src/core/scene/navigation/worldAnchors';
import {
  BEAUTY_ANCHORS,
  BEAUTY_ARRIVALS,
  BEAUTY_MAP_ID,
  BEAUTY_PROPS,
  BEAUTY_PROP_MAP,
  type BeautyPropId,
  BEAUTY_SEATS,
  beautyEntityBuild,
  buildBeautyEntityNav,
  auditBeautySalonLayout,
} from '../../../src/core/scene/hair_salon/beautyMap';
import { CORE_MAP_REGISTRY, auditWeatherExposure, findPairedPortal, mapExposure } from '../../../src/core/scene/mapRegistry';
import { resolveEffectiveNpcLook } from '../../../src/core/actor/humanLooks';
import { createNewSave } from '../../../src/core/rules';
import { WorldNpcService } from '../../../src/ui/scene/actor/worldNpcs';
import { loadContent } from '../../helpers';

const at = (minute: number): number => Date.UTC(2026, 11, 12, 0, 0, 0) + (minute - 8 * 60) * 60_000;

describe('52 号 T05 / T15 / T16 / T17 / T20: 美容院地图、日程与 NPC 外观投影', () => {
  const content = loadContent();

  it('T05 / T20：hair_salon 登记为第 6 张物理地图，indoor 天气暴露审计通过，成对门户对称，走廊与宠物等候垫全可达', () => {
    expect(CORE_MAP_REGISTRY.map((m) => m.id)).toContain('hair_salon');
    expect(CORE_MAP_REGISTRY.length).toBe(7);
    expect(mapExposure('boutique')).toBe('indoor');
    expect(mapExposure('hair_salon')).toBe('indoor');
    expect(auditWeatherExposure()).toEqual({ ok: true, errors: [] });

    const townToBeauty = findPairedPortal('town', 'town_to_hair_salon');
    const beautyToTown = findPairedPortal('hair_salon', 'hair_salon_entry');
    expect(townToBeauty?.targetMapId).toBe('hair_salon');
    expect(beautyToTown?.targetMapId).toBe('town');
    expect(townToBeauty?.targetPortalId).toBe(beautyToTown?.id);

    const layoutAudit = auditBeautySalonLayout();
    expect(layoutAudit).toEqual({ ok: true, errors: [] });
    // 补充 #4：宠物等候垫在休息等候区 (840,570–1400,860) 内
    expect(BEAUTY_ANCHORS.petWaitingMat.x).toBeGreaterThanOrEqual(840);
    expect(BEAUTY_ANCHORS.petWaitingMat.x).toBeLessThanOrEqual(1400);
    expect(BEAUTY_ANCHORS.petWaitingMat.y).toBeGreaterThanOrEqual(570);
    expect(BEAUTY_ANCHORS.petWaitingMat.y).toBeLessThanOrEqual(860);
  });

  it('T16 + 补充 #2：营业时间 08:00–21:00（中午 12:30 和晚间 20:00 均可玩），Anna 单一真实在岗于星光美容院', () => {
    expect(SHOP_HOURS.hair_salon).toEqual({ openMinute: 8 * 60, closeMinute: 21 * 60 });
    expect(isShopOpenAt('hair_salon', 10 * 60)).toBe(true);
    expect(isShopOpenAt('hair_salon', 12 * 60 + 30)).toBe(true);
    expect(isShopOpenAt('hair_salon', 20 * 60)).toBe(true);
    expect(isShopOpenAt('hair_salon', 21 * 60 + 30)).toBe(false);

    const svc = new WorldNpcService();
    svc.prewarm(['anna']);
    const at10 = svc.placement('anna', at(10 * 60))!;
    expect(at10.mapId).toBe('hair_salon');
    const at1230 = svc.placement('anna', at(12 * 60 + 30))!;
    expect(at1230.mapId).toBe('hair_salon');
    const at2000 = svc.placement('anna', at(20 * 60))!;
    expect(at2000.mapId).toBe('hair_salon');
  });

  it('T15：hair_salon 服务椅借调走真实坐姿插值，坐稳前 leaseSeated=false，坐稳后为 true，释放后清空', () => {
    const svc = new WorldNpcService();
    svc.prewarm(['claire']);
    const t0 = at(10 * 60);
    const res = svc.startLease(
      'claire',
      {
        owner: 'hair_salon',
        taskId: 'swt_seat_test',
        final: 'stay',
        stops: [
          { mapId: 'hair_salon', anchorId: 'hs_entry_in', activity: 'leave', facing: 'right' },
          {
            mapId: 'hair_salon',
            anchorId: 'hs_seat_style_approach',
            activity: 'sit',
            facing: 'down',
            seat: { benchId: 'hs_seat_style', seat: 1, fallback: 'hs_seat_style_approach' },
          },
        ],
      },
      t0,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(svc.leaseSeated('claire', 'hair_salon', res.handle, t0)).toBe(false);

    let seatedAt: number | null = null;
    for (let t = t0 + 100; t <= t0 + 180_000 && seatedAt === null; t += 100) {
      const p = svc.placement('claire', t);
      svc.tick(t, 100, { mapId: p?.mapId ?? 'town', player: { x: 200, y: 200 } });
      if (svc.leaseSeated('claire', 'hair_salon', res.handle, t)) seatedAt = t;
    }
    expect(seatedAt).not.toBeNull();
    expect(svc.endLease('claire', res.handle)).toBe(true);
    expect(svc.hasLease('claire', seatedAt!)).toBe(false);
  });

  it('T17 / R02：实名 NPC 美容外观跨场景生效；午夜后临时妆容失效但永久发型/发色/瞳色保持；不同角色存档隔离', () => {
    const saveA = createNewSave(
      {
        characterId: 'c_a',
        nickname: '小莓A',
        appearance: { skin: 'peach', eyes: 'violet' },
        outfit: {
          hairStyle: 'hair_long', hairColor: 'hairc_yellow', dress: 'dress_pink', shoes: 'shoes_pink',
          socks: 'socks_none', gloves: 'gloves_none', crown: 'crown_gold', bag: 'bag_none',
          wings: 'wings_none', wand: 'wand_none', lips: 'lips_natural', blush: 'blush_pink', eyeshadow: 'eyes_none',
        },
        themeId: 'strawberry',
        petKind: 'rabbit',
        petName: '雪球',
      },
      content,
      at(10 * 60),
    );
    const saveB = createNewSave(
      {
        characterId: 'c_b',
        nickname: '小莓B',
        appearance: { skin: 'peach', eyes: 'violet' },
        outfit: saveA.profile.outfit,
        themeId: 'strawberry',
        petKind: 'cat',
        petName: '橘子',
      },
      content,
      at(10 * 60),
    );

    const midnight = at(24 * 60);
    saveA.npcs.beautyOverrides = {
      claire: {
        hairStyle: 'hair_curly',
        hairColor: 'hairc_pink',
        eyes: 'blue',
        lips: 'lips_red',
        blush: 'blush_rose',
        eyeshadow: 'eyes_gold',
        updatedAt: at(10 * 60),
        makeupExpiresAt: midnight,
        sourceTaskId: 'swt_1',
      },
    };

    // 当天 15:00：发型、发色、瞳色与妆容全部生效
    const afternoon = resolveEffectiveNpcLook(content, 'claire', saveA, at(15 * 60))!;
    expect(afternoon.look.outfit.hairStyle).toBe('hair_curly');
    expect(afternoon.look.outfit.hairColor).toBe('hairc_pink');
    expect(afternoon.look.appearance.eyes).toBe('blue');
    expect(afternoon.look.outfit.lips).toBe('lips_red');
    expect(afternoon.look.outfit.eyeshadow).toBe('eyes_gold');

    // 次日 00:05：临时妆容过期恢复原妆容，永久发型/发色/瞳色保持
    const nextDay = resolveEffectiveNpcLook(content, 'claire', saveA, midnight + 5 * 60_000)!;
    expect(nextDay.look.outfit.hairStyle).toBe('hair_curly');
    expect(nextDay.look.outfit.hairColor).toBe('hairc_pink');
    expect(nextDay.look.appearance.eyes).toBe('blue');
    expect(nextDay.look.outfit.lips).not.toBe('lips_red');
    expect(nextDay.look.outfit.eyeshadow).toBe('eyes_none');

    // 另一角色存档 B 不受影响
    const otherChar = resolveEffectiveNpcLook(content, 'claire', saveB, at(15 * 60))!;
    expect(otherChar.look.outfit.hairStyle).toBe(content.npcs.get('claire')!.look.outfit.hairStyle);
  });
});

describe('57 号 Lane D：美容院只有一张站位来源、导航从注册表派生（半径 11）', () => {
  it('BEAUTY_ANCHORS 从 BEAUTY_PROPS 派生：每张服务椅的顾客 / 员工 / 坐点和道具表逐项相等，不再各写一遍', () => {
    const byProp: ReadonlyArray<readonly [keyof typeof BEAUTY_ANCHORS, BeautyPropId, 'customerStand' | 'staffStand' | 'sitPoint'][]> = [
      [['receptionCustomer', 'reception_desk', 'customerStand'], ['receptionStaff', 'reception_desk', 'staffStand']],
      [['washCustomer', 'seat_wash', 'customerStand'], ['washSit', 'seat_wash', 'sitPoint'], ['washStaff', 'seat_wash', 'staffStand']],
      [['styleCustomer', 'seat_style', 'customerStand'], ['styleSit', 'seat_style', 'sitPoint'], ['styleStaff', 'seat_style', 'staffStand']],
      [['colorCustomer', 'seat_color', 'customerStand'], ['colorSit', 'seat_color', 'sitPoint'], ['colorStaff', 'seat_color', 'staffStand']],
      [['makeupCustomer', 'seat_makeup', 'customerStand'], ['makeupSit', 'seat_makeup', 'sitPoint'], ['makeupStaff', 'seat_makeup', 'staffStand']],
      [['checkoutCustomer', 'checkout_counter', 'customerStand'], ['checkoutStaff', 'checkout_counter', 'staffStand']],
      [['waitingCustomer', 'waiting_bench', 'customerStand'], ['petWaitingMat', 'pet_waiting_mat', 'sitPoint']],
    ];
    for (const [key, propId, field] of byProp.flat()) {
      const expected = BEAUTY_PROP_MAP.get(propId as BeautyPropId)![field]!;
      expect(BEAUTY_ANCHORS[key], `${key} = ${propId}.${field}`).toEqual({ x: expected.x, y: expected.y });
    }
    // 不属于道具的三个点仍是字面量：进门落点、出门站位、店长岗位
    expect(BEAUTY_ANCHORS.entryIn).toEqual({ x: BEAUTY_ARRIVALS.entry.point.x, y: BEAUTY_ARRIVALS.entry.point.y });
    // 注册表里四张服务椅的 approach / staff / seat 锚点和 NPC 用的 BEAUTY_SEAT_ANCHORS 同源
    const registry = registryFromManifest(beautyEntityBuild());
    for (const zone of ['wash', 'style', 'color', 'makeup'] as const) {
      const seat = BEAUTY_SEATS[zone];
      expect(entityAnchorPoint(registry, `${BEAUTY_MAP_ID}:${seat.id}`, 'approach')).toEqual({ x: seat.approach.x, y: seat.approach.y });
      expect(entityAnchorPoint(registry, `${BEAUTY_MAP_ID}:${seat.id}`, 'staff')).toEqual({ x: seat.staff.x, y: seat.staff.y });
      expect(entityAnchorPoint(registry, `${BEAUTY_MAP_ID}:${seat.id}`, 'seat')).toEqual({ x: seat.sit.x, y: seat.sit.y });
      expect(BEAUTY_SEAT_ANCHORS[`hs_seat_${zone}_seat_1`]!.seat).toMatchObject({ x: seat.sit.x, y: seat.sit.y });
    }
    expect(entityAnchorPoint(registry, `${BEAUTY_MAP_ID}:entry_door`, 'portal')).toEqual({ x: 54, y: 450 });
    expect(entityAnchorPoint(registry, `${BEAUTY_MAP_ID}:exit_door`, 'portal')).toEqual({ x: 1386, y: 450 });
    expect(BEAUTY_PROPS).toHaveLength(33);
  });

  it('寻路用按身位 11 膨胀、从注册表派生的细格：每个 approach 站位都站得下半径 11 的玩家、在膨胀细格上、从入口走得过去；同版本不重建', () => {
    const registry = registryFromManifest(beautyEntityBuild());
    const colliders = registry.queryMapColliders(BEAUTY_MAP_ID);
    const nav = buildBeautyEntityNav(registry);
    expect(nav.cellSize).toBe(10);
    expect(buildBeautyEntityNav(registry)).toBe(nav);
    // 1440×900 / 10 = 144 列 × 90 行
    expect(nav.inflated.rows).toBe(90);
    expect(nav.inflated.cols).toBe(144);
    for (const { instanceId, anchor } of registry.queryMapAnchors(BEAUTY_MAP_ID, 'approach')) {
      expect(canOccupy(anchor.point, PLAYER_FOOTPRINT, colliders), `${instanceId}#${anchor.id} 可站`).toBe(true);
      expect(isPixelWalkable(nav.inflated, anchor.point.x, anchor.point.y), `${instanceId}#${anchor.id} 在膨胀细格上`).toBe(true);
      expect(planApproachPath(nav.inflated, BEAUTY_ARRIVALS.entry.point, [anchor.point]).status, `${instanceId}#${anchor.id}`).toBe('path_found');
    }
  });
});
