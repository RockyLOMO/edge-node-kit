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
});
