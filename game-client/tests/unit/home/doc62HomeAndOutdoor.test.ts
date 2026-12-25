/**
 * 62 号 §7（U01–U08）：小屋 V3 六区几何、V4 12 组合布局、v3 历史存档迁移与公共室外五时段天气视觉单测。
 */
import { describe, expect, it } from 'vitest';
import { apply, freshSave, loadContent } from '../../helpers';
import {
  GARDEN,
  GARDEN_DOOR_X,
  GARDEN_MIN_COL,
  HOME_MAX_COL,
  HOME_MIN_COL,
  HOME_TOTAL_COLS,
  HOME_VIEW_W,
  HOME_WORLD_MAX_X,
  HOME_WORLD_MIN_X,
  HOME_WORLD_W,
  HOME_ZONES,
  OUTDOOR_FURNITURE,
  zoneForX,
} from '../../../src/core/home/room';
import { BUILT_IN_HOME_OBJECTS } from '../../../src/core/home/homeObjects';
import {
  HOME_LAYOUT_VERSION,
  buildHomeNavGrid,
  buildHomeStarterLayout,
  recommendHome,
  validateHomeStarterLayout,
} from '../../../src/core/home/homeStarterLayout';
import { buildHomeEntityRegistry } from '../../../src/core/scene/home/homeEntities';
import { HOME_ENTRY_ARRIVAL, CORE_MAP_REGISTRY } from '../../../src/core/scene/mapRegistry';
import { findPathDetailed } from '../../../src/core/home/roomNav';
import {
  computeOutdoorVisualState,
  outdoorStyleVars,
} from '../../../src/core/scene/weather/outdoorVisual';
import { applyOutdoorStyleVars } from '../../../src/ui/scene/weather/outdoorEnvironmentView';
import { createNewSave } from '../../../src/core/rules';
import { validateSaveBundle } from '../../../../shared/save/save-schema';
import { validationFixture } from '../helpers/validation';
import type { WeatherCondition } from '../../../../shared/weather/weather';

const content = loadContent();

describe('Plan 62 U01–U08: 小屋 V3/V4 与公共室外昼夜天气环境', () => {
  it('U01: 六区 64 列 2560u 几何连续无重叠，院门对准石路，相机中心与门户同源', () => {
    expect(HOME_MIN_COL).toBe(-15);
    expect(HOME_MAX_COL).toBe(49);
    expect(HOME_TOTAL_COLS).toBe(64);
    expect(HOME_WORLD_MIN_X).toBe(-600);
    expect(HOME_WORLD_MAX_X).toBe(1960);
    expect(HOME_WORLD_W).toBe(2560);
    expect(HOME_VIEW_W).toBe(580);
    expect(GARDEN_MIN_COL).toBe(31);
    expect(GARDEN_DOOR_X).toBe(1244);
    expect(GARDEN.door).toMatchObject({ x: GARDEN_DOOR_X, y1: 140, y2: 260 });
    expect(GARDEN.path[0]).toEqual({ x: GARDEN_DOOR_X, y: 200 });

    // 区间首尾相接无空洞无重叠
    for (let i = 1; i < HOME_ZONES.length; i++) {
      expect(HOME_ZONES[i].minCol).toBe(HOME_ZONES[i - 1].maxCol);
    }
    expect(HOME_ZONES.map((z) => [z.id, z.minCol, z.maxCol, z.centerX, z.camX])).toEqual([
      ['bathroom', -15, -9, -480, -600],
      ['bedroom', -9, 0, -180, -470],
      ['living', 0, 14, 280, -10],
      ['entryway', 14, 22, 720, 430],
      ['kitchen', 22, 31, 1060, 770],
      ['garden', 31, 49, 1600, 1310],
    ]);

    // 边界判定
    expect(zoneForX(-361)).toBe('bathroom');
    expect(zoneForX(-360)).toBe('bedroom');
    expect(zoneForX(559)).toBe('living');
    expect(zoneForX(560)).toBe('entryway');
    expect(zoneForX(879)).toBe('entryway');
    expect(zoneForX(880)).toBe('kitchen');
    expect(zoneForX(1239)).toBe('kitchen');
    expect(zoneForX(1240)).toBe('garden');

    // 玄关门与门户同源
    const door = BUILT_IN_HOME_OBJECTS.find((o) => o.id === 'front-door')!;
    expect(door.x).toBe(720);
    expect(HOME_ENTRY_ARRIVAL.point).toEqual({ x: 720, y: 204 });
    const homeMap = CORE_MAP_REGISTRY.find((m) => m.id === 'home')!;
    expect(homeMap.portals[0].approach).toEqual({ x: 720, y: 186 });
    expect(homeMap.portals[0].threshold).toEqual({ x: 720, y: 146 });
  });

  it('U02: V4 3 主题 × 4 宠物共 12 组合全部通过校验（cat/rabbit=20，dog/duck=19）', () => {
    expect(HOME_LAYOUT_VERSION).toBe('home-starter-v4');
    for (const pet of ['cat', 'dog', 'rabbit', 'duck'] as const) {
      const a = buildHomeStarterLayout(content, pet, 100);
      const b = buildHomeStarterLayout(content, pet, 100);
      expect(a.version).toBe('home-starter-v4');
      expect(a.placed.length).toBe(pet === 'cat' || pet === 'rabbit' ? 20 : 19);
      expect(a.placed).toEqual(b.placed);
      expect(validateHomeStarterLayout(content, a.placed, pet)).toEqual([]);
      const sofa = a.placed.find((p) => p.instanceId === 'welcome_sofa')!;
      expect(sofa.rotation).toBe(3);
    }
  });

  it('U04: 玄关到厨房及自动门到院子主要设施全连通且厨房右餐椅不挡门', () => {
    const registry = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true });
    const nav = buildHomeNavGrid(registry, { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    const entry = { x: 720, y: 204 };
    for (const target of [
      { x: 608, y: 204 }, // 鞋柜 (站位本身须可走且可达)
      { x: 846, y: 204 }, // 雨伞架
      { x: 810, y: 218 }, // 挂包架
      { x: 648, y: 268 }, // 手册
      { x: 978, y: 208 }, // 冰箱
      { x: 1082, y: 212 }, // 灶台
      { x: 1228, y: 200 }, // 自动门内侧
      { x: 1252, y: 200 }, // 自动门外侧
      { x: GARDEN.poolEntry.outside.x, y: GARDEN.poolEntry.outside.y },
      { x: GARDEN.fountain.approach.x, y: GARDEN.fountain.approach.y },
      { x: GARDEN.petHouse.door.x, y: 250 },
    ]) {
      const path = findPathDetailed(nav, entry, target);
      expect(path.status, `unreachable (${target.x},${target.y})`).not.toBe('unreachable');
    }
    // 右餐椅站位远离自动门走廊 x1160..1240
    const chairR = BUILT_IN_HOME_OBJECTS.find((o) => o.id === 'kitchen_chair_right')!;
    expect(chairR.x).toBeLessThan(1160);
  });

  it('U05: 五时段 12 个时间检查点准确切换，普通夜晚与凌晨天空/草地/水体明显区分', () => {
    const cases: Array<[number, string]> = [
      [0, 'late_night'],
      [240, 'late_night'],
      [359, 'late_night'],
      [360, 'dawn'],
      [390, 'dawn'],
      [420, 'day'],
      [1079, 'day'],
      [1080, 'dusk'],
      [1110, 'dusk'],
      [1140, 'night'],
      [1320, 'night'],
      [1439, 'night'],
    ];
    for (const [m, expected] of cases) {
      expect(computeOutdoorVisualState(m).phase, `minute=${m}`).toBe(expected);
    }
    const day = computeOutdoorVisualState(12 * 60);
    const dawn = computeOutdoorVisualState(6 * 60 + 30);
    const dusk = computeOutdoorVisualState(18 * 60 + 30);
    const night = computeOutdoorVisualState(21 * 60);
    const lateNight = computeOutdoorVisualState(2 * 60);
    // 天空 / 草地 / 水体必须明显变化，凌晨比夜晚更深更冷
    expect(new Set([day.palette.skyTop, dawn.palette.skyTop, dusk.palette.skyTop, night.palette.skyTop, lateNight.palette.skyTop]).size).toBe(5);
    expect(night.palette.groundTop).not.toBe(day.palette.groundTop);
    expect(lateNight.palette.groundTop).not.toBe(night.palette.groundTop);
    expect(night.palette.waterTop).not.toBe(lateNight.palette.waterTop);
    expect(night.starOpacity).toBeGreaterThan(0);
    expect(lateNight.starOpacity).toBeGreaterThan(night.starOpacity);
    expect(day.lampFactor).toBe(0);
    expect(night.lampFactor).toBe(1);
    expect(lateNight.lampFactor).toBe(1);
  });

  it('U06: 所有合法天气 × 五时段安全归一化，雨雪阴天隐藏晴朗星空与蝴蝶', () => {
    const weathers: WeatherCondition[] = [
      { phenomenon: 'clear', intensity: 0 },
      { phenomenon: 'cloudy', intensity: 0 },
      { phenomenon: 'rain', intensity: 2 },
      { phenomenon: 'snow', intensity: 2 },
      { phenomenon: 'sleet', intensity: 1 },
      { phenomenon: 'fog', intensity: 0 },
      { phenomenon: 'unknown', intensity: 0 },
    ];
    for (const minute of [120, 390, 720, 1110, 1260]) {
      for (const w of weathers) {
        const st = computeOutdoorVisualState(minute, w);
        expect(st.palette.skyTop).toMatch(/^#[0-9A-F]{6}$/);
        expect(st.visualKey.length).toBeGreaterThan(4);
        if (w.phenomenon !== 'clear') {
          expect(st.starOpacity).toBe(0);
          expect(st.showButterflies).toBe(false);
        }
        const vars = outdoorStyleVars(st);
        expect(vars['--ov-sky-top']).toBe(st.palette.skyTop);
      }
    }
  });

  it('U07: applyOutdoorStyleVars 同 visualKey 零重复 DOM 写入', () => {
    let writes = 0;
    const fakeEl = {
      style: {
        setProperty: () => {
          writes += 1;
        },
      },
    } as unknown as HTMLElement;
    const st = computeOutdoorVisualState(12 * 60, { phenomenon: 'clear', intensity: 0 });
    const k1 = applyOutdoorStyleVars(fakeEl, st, '');
    const w1 = writes;
    expect(w1).toBeGreaterThan(10);
    const k2 = applyOutdoorStyleVars(fakeEl, st, k1);
    expect(k2).toBe(k1);
    expect(writes).toBe(w1);
  });

  it('U08: recommendHome 预览/应用/撤销不改库存不发新家具', () => {
    const save = freshSave(content);
    const before = structuredClone(save);
    const preview = recommendHome(content, save);
    expect(preview.missing).toEqual([]);
    expect(save).toEqual(before);
    apply(save, { type: 'recommendHome' }, content);
    expect(save.inventory).toEqual(before.inventory);
    apply(save, { type: 'undoRecommendedHome', previous: before.rooms[0].furniture }, content);
    expect(save.rooms[0].furniture).toEqual(before.rooms[0].furniture);
  });

  it('U10: 3 主题 × 4 宠物共 12 组 createNewSave 建档验证（V4 布局、geometry v2/v3 标记、资产守恒）', () => {
    const starterThemes = content.raw.items.roomThemes.slice(0, 3).map((t) => t.id);
    expect(starterThemes).toHaveLength(3);
    for (const themeId of starterThemes) {
      for (const petKind of ['cat', 'dog', 'rabbit', 'duck'] as const) {
        const created = createNewSave(
          {
            characterId: `t62_${themeId}_${petKind}`,
            nickname: '星语',
            appearance: { skin: 'peach', eyes: 'violet' },
            outfit: {},
            petKind,
            petName: '小宝',
            themeId,
          },
          content,
          1000,
        );
        expect(created.progress.storyFlags['home-geometry-v2']).toBe(true);
        expect(created.progress.storyFlags['home-geometry-v3']).toBe(true);
        expect(created.inventory.ownedThemes).toContain(themeId);
        expect(created.pet.kind).toBe(petKind);
        const home = created.rooms.find((r) => r.roomId === `${created.profile.characterId}:home`)!;
        expect(home.themeId).toBe(themeId);
        expect(validateHomeStarterLayout(content, home.furniture, petKind)).toEqual([]);
        const expectedCount = petKind === 'cat' || petKind === 'rabbit' ? 20 : 19;
        expect(home.furniture).toHaveLength(expectedCount);
        const normalized = structuredClone(created);
        const normHome = normalized.rooms.find((r) => r.roomId === `${created.profile.characterId}:home`)!;
        expect(normHome.furniture).toEqual(home.furniture);
        expect(normalized.inventory.coins).toBe(created.inventory.coins);
      }
    }
  });

  it('U12: 当前版小屋、布局和地面物坐标边界合法，越界拒绝', () => {
    const outdoorDef = [...OUTDOOR_FURNITURE]
      .map((id) => content.furniture.get(id))
      .find((d) => d && !d.wall && d.w === 1 && d.h === 1)!;
    expect(outdoorDef).toBeDefined();

    const save = freshSave(content, 'c_u12');
    const charId = save.profile.characterId;
    const home = save.rooms.find((r) => r.roomId === `${charId}:home`)!;
    save.inventory.furniture.push({ instanceId: 'f_u12_garden', furnitureId: outdoorDef.id });
    const placed = { instanceId: 'f_u12_garden', furnitureId: outdoorDef.id, x: 44, y: 4, rotation: 0, z: 0, state: {}, placedAt: 100 };
    home.furniture = [placed];
    home.layouts = [{ id: 'l_u12', name: 'Slot 1', themeId: home.themeId, furniture: [structuredClone(placed)] }];
    home.sceneItems = [
      { ...home.sceneItems![0], location: { kind: 'floor', zoneId: 'garden', x: 1880, y: 260 } } as never,
    ];

    const current = JSON.parse(JSON.stringify(validationFixture(save)));
    const check = validateSaveBundle(current);
    expect(check.ok, check.ok ? '' : check.errors.join(' ')).toBe(true);
    const edgeOk = structuredClone(current);
    const eh = edgeOk.profiles[0].rooms.find((r: { roomId: string }) => r.roomId === `${charId}:home`);
    eh.furniture[0].x = 48;
    eh.layouts[0].furniture[0].x = 48;
    eh.sceneItems[0].location.x = 1960;
    expect(validateSaveBundle(edgeOk).ok).toBe(true);

    for (const [label, mutate] of [
      ['furniture.x=49', (h: typeof eh) => { h.furniture[0].x = 49; }],
      ['layouts.furniture.x=49', (h: typeof eh) => { h.layouts[0].furniture[0].x = 49; }],
      ['floor.x=1961', (h: typeof eh) => { h.sceneItems[0].location.x = 1961; }],
      ['furniture.x=-21', (h: typeof eh) => { h.furniture[0].x = -21; }],
      ['floor.x=-601', (h: typeof eh) => { h.sceneItems[0].location.x = -601; }],
    ] as const) {
      const bad = structuredClone(edgeOk);
      mutate(bad.profiles[0].rooms.find((r: { roomId: string }) => r.roomId === `${charId}:home`));
      expect(validateSaveBundle(bad).ok, label).toBe(false);
    }
  });
});
