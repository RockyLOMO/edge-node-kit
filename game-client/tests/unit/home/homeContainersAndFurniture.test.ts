/**
 * M4 单元测试：
 * - T15 & T43: 固定与购买同类家具能力统一（wardrobe vs mirror vs vanity 明确区分，多箱子独立开合/容量隔离）
 * - T16 & T17 & T45: 物品位置单一真相、飞行期间隐藏源实体（防双球/双物品）、手满/箱满校验不丢物
 * - T18: 宠物交互按物品类型区分球（ball）与毛绒熊（plush），不再一律当成皮球
 */
import { describe, expect, it } from 'vitest';
import { functionOfFurniture, BUILT_IN_HOME_OBJECT_MAP } from '../../../src/core/home/homeObjects';
import { applyItemDrop } from '../../../src/core/interaction/interactionRules';
import { defaultBedroomItems, resolveItemWorldPose, TOYBOX_OWNER } from '../../../src/core/interaction/location';
import { collectRoomAnchors, type SceneItemInstance } from '../../../src/core/interaction/object';
import { renderRoomSVG } from '../../../src/renderers/home/roomScene';
import { renderFurnitureSVG } from '../../../src/renderers/home/furniture';
import { P2_FURNITURE_ART, P2_NATIVE_ART_IDS } from '../../../src/renderers/home/furnitureExpansion';
import { boxShadow, cabinetFeet, HOME_STYLE, plushCushion, recessedCubby, topDeck } from '../../../src/renderers/home/homeStyle';
import { makeRoom } from '../../../src/core/save/default';
import { loadContent } from '../../helpers';

describe('M4 Unified Furniture Capabilities, Multi-Container Isolation & Toy Transfer', () => {
  const content = loadContent();

  it('T15: 衣柜/镜子/梳妆台能力语义分离，内置与购买家具走同一能力分类', () => {
    expect(BUILT_IN_HOME_OBJECT_MAP.get('wardrobe')?.fn).toBe('wardrobe');
    expect(BUILT_IN_HOME_OBJECT_MAP.get('mirror')?.fn).toBe('mirror');

    expect(functionOfFurniture(content.furniture.get('wardrobe')!)).toBe('wardrobe');
    expect(functionOfFurniture(content.furniture.get('mirror')!)).toBe('mirror');
    expect(functionOfFurniture(content.furniture.get('vanity')!)).toBe('vanity');
    expect(functionOfFurniture(content.furniture.get('pink_fridge')!)).toBe('open_fridge');
    expect(functionOfFurniture(content.furniture.get('toy_kitchen')!)).toBe('cook_stove');
    expect(functionOfFurniture(content.furniture.get('cloud_chair')!)).toBe('sit_chair');
    expect(functionOfFurniture(content.furniture.get('moon_sofa')!)).toBe('sit_chair');
    expect(functionOfFurniture(content.furniture.get('toybox')!)).toBe('toybox');
  });

  it('T43: 两个玩具箱（内置 + 购买）拥有独立容器开合状态与容量归属，互不串态', () => {
    const placedToybox = {
      instanceId: 'f_toybox_2',
      furnitureId: 'toybox',
      x: 5,
      y: 3,
      rotation: 0,
      z: 0,
      state: {},
      placedAt: 1,
    };
    const anchors = collectRoomAnchors(content.furniture, [placedToybox]);
    const items: SceneItemInstance[] = [
      ...defaultBedroomItems(),
      {
        instanceId: 'bi_extra_1',
        defId: 'teddy_bear',
        location: { kind: 'container', owner: { kind: 'furniture', id: 'f_toybox_2' }, slotId: 'slot_0' },
        state: {},
      },
    ];
    // 只打开购买的 f_toybox_2，关闭内置 bedroom_toybox
    const isOpen = (owner: { kind: string; id: string }) => owner.id === 'f_toybox_2';
    const insideBuiltIn = items.find((i) => i.location.kind === 'container' && i.location.owner.id === 'bedroom_toybox')!;
    const insidePlaced = items.find((i) => i.instanceId === 'bi_extra_1')!;

    const poseBuiltIn = resolveItemWorldPose(insideBuiltIn, items, anchors, { x: 0, y: 290, facing: 1 }, { x: 40, y: 290 }, isOpen);
    const posePlaced = resolveItemWorldPose(insidePlaced, items, anchors, { x: 0, y: 290, facing: 1 }, { x: 40, y: 290 }, isOpen);
    expect(poseBuiltIn.visible).toBe(false);
    expect(posePlaced.visible).toBe(true);
  });

  it('T18: 交给宠物时按物品能力明确区分球（ball）与毛绒熊（plush），飞行隐藏期不产生双球', () => {
    const items = defaultBedroomItems();
    const ballRes = applyItemDrop(items, 'bi_ball_1', { kind: 'actor', actorId: 'pet' }, { x: -100, y: 300 });
    expect(ballRes.ok).toBe(true);
    expect(ballRes.petInteractionKind).toBe('ball');

    const bearRes = applyItemDrop(items, 'bi_teddy_1', { kind: 'actor', actorId: 'pet' }, { x: -100, y: 300 });
    expect(bearRes.ok).toBe(true);
    expect(bearRes.petInteractionKind).toBe('plush');

    // 渲染期间传入 hiddenItemIds（飞行代理活跃时），静态场景不再重复绘制同一个球
    const room = makeRoom('c_m4', 'home', 'pink_dream', []);
    const normalSvg = renderRoomSVG(content, room, { liveSim: true });
    expect(normalSvg).toContain('data-scene-item="bi_ball_1"');

    const flyingSvg = renderRoomSVG(content, room, {
      liveSim: true,
      bedroomV3: {
        wardrobeOpen: false,
        toyboxOpen: false,
        bedBlanketOn: true,
        bedPillowSide: 'left',
        hiddenItemIds: new Set(['bi_ball_1']),
      },
    });
    expect(flyingSvg).not.toContain('data-scene-item="bi_ball_1"');
    expect(TOYBOX_OWNER.id).toBe('bedroom_toybox');
  });

  it('小屋全部家具统一糖果绘本 3/4 立体原语：零静态 id、零 NaN、P2 小屋家具全部原生画布比例且保留互动标记', () => {
    const homeFurniture = content.raw.items.furniture.filter((def) => def.rooms.includes('home'));
    expect(homeFurniture.length).toBeGreaterThanOrEqual(50);

    const extractIds = (markup: string): string[] =>
      [...markup.matchAll(/(?:^|\s)id=(["'])([^"']+)\1/g)].map((m) => m[2]).filter(Boolean);

    for (const def of homeFurniture) {
      const svg = renderFurnitureSVG(def);
      const svgSecond = renderFurnitureSVG(def);
      expect(svg, def.id).toMatch(/^<svg\b[^>]*>/);
      expect(svg, def.id).toMatch(/<(path|rect|ellipse|circle|polygon)\b/);
      expect(svg, `${def.id} 不得含 NaN`).not.toContain('NaN');
      const idsFirst = extractIds(svg);
      const idsSecond = extractIds(svgSecond);
      expect(new Set(idsFirst).size, `${def.id} 单次渲染不得有重复 SVG id`).toBe(idsFirst.length);
      expect(
        idsSecond.filter((id) => idsFirst.includes(id)),
        `${def.id} 连续两次渲染不得产生静态/冲突 SVG id`,
      ).toEqual([]);
      if (P2_FURNITURE_ART[def.id]) {
        expect(P2_NATIVE_ART_IDS.has(def.id), `${def.id} 应走原生 artW×artH 渲染而非 80×80 非等比拉伸`).toBe(true);
      }
    }

    // 关键交互标记与状态切换不可回归
    expect(renderFurnitureSVG(content.furniture.get('tv_console')!)).toContain('data-tv-screen="true"');
    expect(renderFurnitureSVG(content.furniture.get('sofa')!, { rotation: 3 })).toContain('data-sofa-back="true"');
    const clockSvg = renderFurnitureSVG(content.furniture.get('clock')!);
    expect(clockSvg).toContain('data-clock-hour="1"');
    expect(clockSvg).toContain('data-clock-min="1"');
    expect(clockSvg).toContain('data-clock-sec="1"');
    const photoSvg = renderFurnitureSVG(content.furniture.get('photo_wall')!, {
      photoFrames: [
        { photo: null, label: 'Frame 1' },
        { photo: null, label: 'Frame 2' },
        { photo: null, label: 'Frame 3' },
      ],
    });
    expect(photoSvg).toContain('data-photo-frame="0"');
    expect(photoSvg).toContain('data-photo-frame="1"');
    expect(photoSvg).toContain('data-photo-frame="2"');

    const toggleCases: Array<[string, Record<string, boolean>]> = [
      ['wardrobe', { open: true }],
      ['toybox', { open: true }],
      ['dresser', { open: true }],
      ['pink_fridge', { open: true }],
      ['star_curtain', { open: true }],
      ['gift_box', { open: true }],
      ['flower_stand', { bloom: true }],
      ['star_tent', { on: true }],
      ['pet_tub', { bubbles: true }],
      ['shell_lamp', { on: true }],
      ['flower_light', { on: true }],
      ['table', { tea: true }],
      ['vanity_stool', { sitting: true }],
      ['moon_sofa', { sitting: true }],
      ['cloud_chair', { sitting: true }],
    ];
    for (const [id, state] of toggleCases) {
      const def = content.furniture.get(id)!;
      expect(renderFurnitureSVG(def, { state }), `${id} 状态切换应改变画面`).not.toBe(renderFurnitureSVG(def));
    }

    // 共享 3/4 立体原语：零静态 id，阴影与装饰落影不拦截点击
    const shadowMarkup = boxShadow(4, 50, 60, 8);
    expect(shadowMarkup).toContain('pointer-events="none"');
    expect(shadowMarkup).not.toMatch(/\bid=/);
    const deckMarkup = topDeck(2, 4, 76, 12, {
      stroke: HOME_STYLE.pink.stroke,
      lipFill: HOME_STYLE.pink.light,
      castFill: HOME_STYLE.pink.cast,
    });
    expect(deckMarkup).toContain('pointer-events="none"');
    expect(deckMarkup).not.toMatch(/\bid=/);
    const cubbyMarkup = recessedCubby(10, 20, 56, 26, {
      fill: HOME_STYLE.pink.soft,
      stroke: HOME_STYLE.wood.stroke,
      castFill: HOME_STYLE.pink.cast,
      ledgeFill: HOME_STYLE.wood.light,
    });
    expect(cubbyMarkup).toContain('pointer-events="none"');
    expect(cabinetFeet(10, 60, 90, 8, 8, HOME_STYLE.pink.trim, HOME_STYLE.pink.stroke)).not.toMatch(/\bid=/);
    expect(plushCushion(20, 12, 16, 8, { topFill: HOME_STYLE.pink.fill, rimFill: HOME_STYLE.pink.mid, stroke: HOME_STYLE.pink.stroke })).not.toMatch(/\bid=/);
  });
});
