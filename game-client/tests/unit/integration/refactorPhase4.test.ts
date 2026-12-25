import { homeStarterPlacement } from '../../../src/core/save/default';
import { describe, expect, it } from 'vitest';
import { loadContent } from '../../helpers';
import { HOME_MIN_COL, HOME_TOTAL_COLS, HOME_VIEW_W, HOME_ZONES, zoneForX } from '../../../src/core/home/room';
import { BUILT_IN_HOME_OBJECT_MAP, bedSleepSpec, chairSeatSpec, functionOfFurniture } from '../../../src/core/home/homeObjects';
import { SUPERMARKET_ZONES } from '../../../src/core/inventory/shopCatalog';
import { buildNavGrid, findPath, isPixelWalkable } from '../../../src/core/home/roomNav';
import { applyAction, createNewSave, roomOf } from '../../../src/core/rules';
import { renderRoomSVG } from '../../../src/renderers/home/roomScene';

describe('Phase 4 + Home V2: 5 区域大宅（含最左侧卫生间）、统一物品功能属性、跨区主题与超市家居展台', () => {
  const content = loadContent();

  it('5 区域导航网格覆盖卫生间 [-12..-7] → 卧室 [-6..-1] → 客厅 [0..9] → 玄关 [10..13] → 厨房 [14..19]，旧档客厅零迁移兼容', () => {
    const save = createNewSave(
      { characterId: 'p4_c1', nickname: '小莓', appearance: { skin: 'peach', eyes: 'violet' }, outfit: {}, petKind: 'cat', petName: '小橘', themeId: 'strawberry' },
      content,
      1000,
    );
    expect(save.settings.autoFollowCamera).toBe(false);
    const home = roomOf(save, 'home');
    home.furniture = homeStarterPlacement(1000);
    // 旧档默认客厅家具均在 x ∈ [0..9]
    for (const p of home.furniture) {
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(p.x).toBeLessThan(10);
    }
    const nav = buildNavGrid(content.furniture, home.furniture, { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    expect(nav.originCol).toBe(-15);
    expect(nav.cols).toBe(64); // 62 号 V3：64 列 = 2560u
    expect(isPixelWalkable(nav, -480, 292)).toBe(true); // 卫生间
    expect(isPixelWalkable(nav, -240, 292)).toBe(true); // 卧室
    expect(isPixelWalkable(nav, 720, 292)).toBe(true); // 玄关
    expect(isPixelWalkable(nav, 1024, 292)).toBe(true); // 厨房
    // 可从最左侧卫生间一路寻路走到最右侧厨房
    const path = findPath(nav, { x: -480, y: 292 }, { x: 1120, y: 292 });
    expect(path.length).toBeGreaterThan(0);
    expect(path[path.length - 1].x).toBeGreaterThan(880);
    expect(HOME_ZONES.map((z) => z.id)).toEqual(['bathroom', 'bedroom', 'living', 'entryway', 'kitchen', 'garden']);
    expect(zoneForX(-480)).toBe('bathroom');
    expect(zoneForX(-240)).toBe('bedroom');
    expect(zoneForX(200)).toBe('living');
    expect(zoneForX(720)).toBe('entryway');
    expect(zoneForX(1024)).toBe('kitchen');
    expect(zoneForX(1480)).toBe('garden');
  });

  it('双窗窗帘支持持久化、无墙壁/家具重复静态文字、输出 5 区域内置设施与盖被子睡姿', () => {
    const save = createNewSave(
      { characterId: 'p4_c2', nickname: '小莓', appearance: { skin: 'peach', eyes: 'violet' }, outfit: {}, petKind: 'cat', petName: '小橘', themeId: 'strawberry' },
      content,
      1000,
    );
    const home = roomOf(save, 'home');
    expect(home.curtainsOpen).toBe(true);

    const openSvg = renderRoomSVG(content, home, {
      liveSim: true,
      camX: -90,
      pantryCount: 3,
      tableFood: [{ itemKind: 'treat', sku: 'tomato_egg', quantity: 1 }],
      character: { appearance: save.profile.appearance, outfit: save.profile.outfit },
      charAction: 'sleep',
      sleepBed: {
        id: 'bedroom_bed',
        centerX: -112,
        bottomY: 284,
        pillowY: 214,
        width: 78,
        quiltColor: '#C4B5FD',
        quiltStroke: '#7C3AED',
      },
    });
    expect(openSvg).toContain(`viewBox="-90.0 0 ${HOME_VIEW_W} 360"`);
    expect(openSvg).toContain('data-curtains="1" data-open="true"');
    expect(openSvg).toContain('data-curtains="bedroom" data-open="true"');
    expect(openSvg).toContain('data-home-prop="bath_sink"');
    expect(openSvg).toContain('data-home-prop="bath_toilet"');
    expect(openSvg).toContain('data-home-prop="bath_tub"');
    expect(openSvg).toContain('data-home-prop="wardrobe"');
    expect(openSvg).toContain('data-home-prop="bedroom_bed"');
    expect(openSvg).toContain('data-home-prop="front-door"');
    expect(openSvg).toContain('data-home-prop="fridge"');
    expect(openSvg).toContain('data-home-prop="stove"');
    expect(openSvg).toContain('data-home-prop="kitchen_chair"');
    expect(openSvg).toContain('data-home-prop="dining"');
    expect(openSvg).toContain('data-bed-quilt="true"');
    expect(openSvg).toContain('room-star-phone-inner');
    // 墙壁与家具上不再堆砌重复的静态文字标签
    expect(openSvg).not.toContain('Bedroom · 卧室');
    expect(openSvg).not.toContain('Cozy Bed');

    applyAction(save, { type: 'setCurtains', room: 'home', open: false }, content, { now: 2000, journal: [] });
    expect(home.curtainsOpen).toBe(false);
    const closedSvg = renderRoomSVG(content, home, { liveSim: true, camX: -90 });
    expect(closedSvg).toContain('data-curtains="1" data-open="false"');
    expect(closedSvg).toContain('data-curtains="bedroom" data-open="false"');
    expect(closedSvg).toContain('class="night-veil"');
  });

  it('跨房间布置、独立房间主题（setZoneTheme）、物品功能收口与超市家居展台均生效', () => {
    const save = createNewSave(
      { characterId: 'p4_c3', nickname: '小莓', appearance: { skin: 'peach', eyes: 'violet' }, outfit: {}, petKind: 'cat', petName: '小橘', themeId: 'strawberry' },
      content,
      1000,
    );
    // 任意已拥有家具（如粉色冰箱）可自由跨房间放进卫生间（x=-10）
    save.inventory.coins = 500;
    applyAction(save, { type: 'buy', kind: 'furniture', id: 'pink_fridge' }, content, { now: 1500, journal: [] });
    const fridgeInst = save.inventory.furniture.find((f) => f.furnitureId === 'pink_fridge')!;
    applyAction(save, { type: 'place', room: 'home', instanceId: fridgeInst.instanceId, x: -10, y: 2, rotation: 0, z: 0 }, content, { now: 1600, journal: [] });
    expect(roomOf(save, 'home').furniture.find((p) => p.instanceId === fridgeInst.instanceId)?.x).toBe(-10);

    // 购买新增卫生间/厨房主题并单独套用到指定房间，不影响客厅主主题
    applyAction(save, { type: 'buy', kind: 'theme', id: 'bath_mint' }, content, { now: 1700, journal: [] });
    applyAction(save, { type: 'setZoneTheme', room: 'home', zone: 'bathroom', themeId: 'bath_mint' }, content, { now: 1800, journal: [] });
    expect(roomOf(save, 'home').zoneThemes?.bathroom).toBe('bath_mint');
    expect(roomOf(save, 'home').themeId).toBe('strawberry');

    // 统一物品功能属性 + 床位/椅子朝向计算
    expect(functionOfFurniture(content.furniture.get('pink_fridge')!)).toBe('open_fridge');
    expect(functionOfFurniture(content.furniture.get('toy_kitchen')!)).toBe('cook_stove');
    expect(functionOfFurniture(content.furniture.get('bed')!)).toBe('sleep_bed');
    expect(BUILT_IN_HOME_OBJECT_MAP.get('kitchen_chair')?.seatFacing).toBe('right');
    expect(BUILT_IN_HOME_OBJECT_MAP.get('bath_toilet')?.seatFacing).toBe('down');
    const bedDef = content.furniture.get('bed')!;
    const spec = bedSleepSpec(bedDef, { instanceId: 'f_bed', furnitureId: 'bed', x: 0, y: 2, rotation: 0, z: 0, state: {}, placedAt: 0 });
    expect(spec.centerX).toBe(40);
    const chairDef = content.furniture.get('cloud_chair')!;
    expect(chairSeatSpec(chairDef, { instanceId: 'c1', furnitureId: 'cloud_chair', x: 2, y: 2, rotation: 2, z: 0, state: {}, placedAt: 0 }).facing).toBe('left');
    // 星光超市含家居主题展台第 5 展区
    expect(SUPERMARKET_ZONES.some((z) => z.id === 'decor')).toBe(true);
  });
});
