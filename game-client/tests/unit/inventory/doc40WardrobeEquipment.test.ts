import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BAG_CATALOG,
  MAX_BAGS,
  STARTER_BACKPACK_ID,
  STARTER_TOTE_ID,
  WEARABLE_BAG_SKIN_MAP,
  WEARABLE_HANDHELD_MAP,
  bagStacks,
  defaultPhysicalInventory,
  equipBagInState,
  equipHandheldInState,
  homeRackHookSlots,
  mergeOrAddStack,
  moveBagInState,
  swapHandItemInState,
  unequipHandheldInState,
} from '../../../../shared/inventory/inventory';
import {
  equippedBagsViewOfSave,
  homeRackHookSlotsOfSave,
  physicalOfSave,
} from '../../../src/core/inventory/inventory';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import {
  renderBagArtworkInner,
  renderBagIconSVG,
  renderEquippedBagsLayers,
  renderHandheldIconSVG,
} from '../../../src/renderers/inventory/bagArt';
import { resolveLimbPose } from '../../../src/renderers/actor/limbs';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { renderHomeBagRackInnerSVG } from '../../../src/renderers/home/roomScene';
import { WARDROBE_CATS } from '../../../src/ui/actor/wardrobeCatalogView';
import { buildWardrobePanelConfig } from '../../../src/activities/bedroom/wardrobe';
import type { Game } from '../../../src/game';
import { apply, freshSave, loadContent } from '../../helpers';

const content = loadContent();

/** 仅用于构造 WardrobePanelConfig 时满足 artNode / svgNode 的轻量 DOM stub */
function withMinimalDocumentStub<T>(fn: () => T): T {
  const g = globalThis as unknown as { document?: unknown; Node?: unknown; SVGSVGElement?: unknown };
  const prevDoc = g.document;
  const prevNode = g.Node;
  const prevSvg = g.SVGSVGElement;
  class StubNode {
    attrs = new Map<string, string>();
    style: Record<string, string> = {};
    dataset: Record<string, string> = {};
    textContent = '';
    innerHTML = '';
    children: StubNode[] = [];
    get firstElementChild(): StubNode {
      return this.children[0] ?? new StubNode();
    }
    getAttribute(k: string): string | null {
      return this.attrs.get(k) ?? null;
    }
    setAttribute(k: string, v: string): void {
      this.attrs.set(k, String(v));
    }
    appendChild(c: StubNode): StubNode {
      this.children.push(c);
      return c;
    }
    addEventListener(): void {}
  }
  g.Node = StubNode;
  g.SVGSVGElement = StubNode;
  g.document = {
    documentElement: { dataset: {} },
    createElement: () => new StubNode(),
    createElementNS: () => new StubNode(),
    createTextNode: () => new StubNode(),
  };
  try {
    return fn();
  } finally {
    g.document = prevDoc;
    g.Node = prevNode;
    g.SVGSVGElement = prevSvg;
  }
}

describe('Doc 40 — 实体包具与手持物参数化 SVG、4向解剖手槽与去双画', () => {
  it('全部 17 款可穿戴包包（9 老 + 8 新）与 7 款基础物理包均有独立且合法的程序化 SVG', () => {
    const skinIds = Object.keys(WEARABLE_BAG_SKIN_MAP);
    expect(skinIds).toHaveLength(17);

    const rendered = new Map<string, string>();
    for (const skinId of skinIds) {
      const def = WEARABLE_BAG_SKIN_MAP[skinId];
      const svg = renderBagIconSVG(def.defId, skinId, 48);
      expect(svg, skinId).toContain('<svg');
      expect(svg, skinId).toMatch(/<(path|rect|circle|ellipse|polygon)/);
      expect(svg, skinId).not.toMatch(/<script|javascript:/i);
      const normalized = svg.replace(/u\d+_/g, 'uX_');
      rendered.set(skinId, normalized);
    }
    // 17 款皮肤形态互不退化为同一图标
    expect(new Set(rendered.values()).size).toBe(17);

    // 7 款基础物理包也各自可渲染
    for (const bag of BAG_CATALOG) {
      const inner = renderBagArtworkInner(bag.id);
      expect(inner.length, bag.id).toBeGreaterThan(20);
    }
  });

  it('全部 22 款手持物（6 魔杖 + 8 新增 + 55 号 8 款玩具）均可渲染独立 SVG，且同页多实例无 ID 冲突', () => {
    const handheldIds = Object.keys(WEARABLE_HANDHELD_MAP);
    expect(handheldIds).toHaveLength(22);

    const shapes = new Set<string>();
    for (const id of handheldIds) {
      const svg = renderHandheldIconSVG(id, 48);
      expect(svg, id).toContain('<svg');
      expect(svg, id).toMatch(/<(path|rect|circle|ellipse|polygon)/);
      shapes.add(svg.replace(/u\d+_/g, 'uX_'));
    }
    expect(shapes.size).toBe(22);

    // 多实例作用域 ID 隔离验证
    const u1 = renderBagIconSVG('carry.backpack.basic', 'bag_unicorn_backpack');
    const u2 = renderBagIconSVG('carry.backpack.basic', 'bag_unicorn_backpack');
    const ids1 = [...u1.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    const ids2 = [...u2.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    if (ids1.length > 0) {
      expect(ids1.some((id) => ids2.includes(id))).toBe(false);
    }
  });

  it('character.ts 在传入 equippedBags 时彻底压制旧 outfit.bag / outfit.wand，绝不双画，且四向手槽正确', () => {
    const look = { appearance: { skin: 'peach' as const, eyes: 'violet' as const }, outfit: { ...DEFAULT_OUTFIT, bag: 'bag_heart', wand: 'wand_star' } };

    // 传入空 equippedBags：旧装饰包和旧魔杖均不可再被绘制
    const emptyPhysicalSvg = renderCharacterSVG(look, content, {
      facing: 'down',
      equippedBags: { leftHandBag: undefined, rightHandBag: undefined, backBag: undefined, leftHandheldId: null, rightHandheldId: null },
    });
    expect(emptyPhysicalSvg).not.toContain('data-hand-slot="left_hand"');
    expect(emptyPhysicalSvg).not.toContain('data-hand-slot="right_hand"');
    expect(emptyPhysicalSvg).not.toContain('data-back-bag');

    // 传入物理左手爱心包 + 右手蝴蝶魔法棒 + 背部独角兽双肩包，在全部 4 个朝向上均有对应附件层
    const eq = {
      leftHandBag: {
        instanceId: 'bag_h1',
        defId: 'carry.handbag.small' as const,
        skinId: 'bag_heart',
        ownerId: 'c1',
        location: { kind: 'equipped' as const, slot: 'left_hand' as const },
      },
      rightHandBag: undefined,
      backBag: {
        instanceId: 'bag_u1',
        defId: 'carry.backpack.basic' as const,
        skinId: 'bag_unicorn_backpack',
        ownerId: 'c1',
        location: { kind: 'equipped' as const, slot: 'back' as const },
      },
      leftHandheldId: null,
      rightHandheldId: 'wand_butterfly',
    };

    for (const facing of ['down', 'up', 'left', 'right'] as const) {
      const layers = renderEquippedBagsLayers(facing, eq, resolveLimbPose({ facing, pose: 'stand', bodyType: 'girl' }).hands);
      const combined = layers.backLayer + layers.frontLayer;
      expect(combined, `facing=${facing}`).toContain('bag_h1');
      expect(combined, `facing=${facing}`).toContain('wand_butterfly');
      expect(combined, `facing=${facing}`).toContain('bag_u1');
    }

    const fullSvg = renderCharacterSVG(look, content, { facing: 'down', equippedBags: eq });
    expect(fullSvg).toContain('bag_h1');
    expect(fullSvg).toContain('wand_butterfly');
    expect(fullSvg).toContain('bag_u1');
  });
});

describe('Doc 40 — 单一权威装备状态、2 挂钩玄关架、换手守恒、MAX_BAGS 前置校验与 HUD 边界', () => {
  it('默认 2 挂钩、跨地点远程装备阻断、满 2 钩拒绝第 3 个包且不丢包内物品', () => {
    let state = defaultPhysicalInventory('c1');
    const hooks0 = homeRackHookSlots(state);
    expect(hooks0[0]?.instanceId).toBe(STARTER_BACKPACK_ID);
    expect(hooks0[1]?.instanceId).toBe(STARTER_TOTE_ID);

    // 禁止从衣柜（allowedSourceLocations: ['home_storage']）远程装备挂在玄关的包
    const remoteRes = equipBagInState(state, STARTER_TOTE_ID, 'left_hand', {
      allowedSourceLocations: ['home_storage'],
    });
    expect(remoteRes.ok).toBe(false);
    if (!remoteRes.ok) expect(remoteRes.code).toBe('WRONG_LOCATION');

    // 从玄关现场（allowedSourceLocations: ['home_rack']）允许装备
    const localRes = equipBagInState(state, STARTER_TOTE_ID, 'left_hand', {
      allowedSourceLocations: ['home_rack'],
    });
    expect(localRes.ok).toBe(true);
    if (!localRes.ok) return;
    state = localRes.next;

    // 往帆布包里放入 2 个苹果，换到右手再挂回玄关 1 号钩：内容 100% 守恒
    mergeOrAddStack(
      state,
      'pantry',
      'apple',
      2,
      'c1',
      { kind: 'bag', bagId: STARTER_TOTE_ID },
      () => 'stk_apple_1',
    );

    const swapRes = swapHandItemInState(state, 'left_hand');
    expect(swapRes.ok).toBe(true);
    if (!swapRes.ok) return;
    state = swapRes.next;
    expect(state.hands.right_hand).toEqual({ kind: 'bag', bagId: STARTER_TOTE_ID });
    expect(state.hands.left_hand).toBeNull();
    expect(bagStacks(state, STARTER_TOTE_ID)).toEqual([
      expect.objectContaining({ itemKind: 'pantry', sku: 'apple', quantity: 2 }),
    ]);

    // 挂回玄关 1 号钩
    const hangBack = moveBagInState(
      state,
      STARTER_TOTE_ID,
      { kind: 'home_rack', mapId: 'home', rackId: 'home_bag_rack', hookIndex: 1 },
      1000,
    );
    expect(hangBack.ok).toBe(true);
    if (!hangBack.ok) return;
    state = hangBack.next;

    // 此时玄关 2 个钩已满，新增第 3 个包尝试挂上玄关被 RACK_FULL 拒绝
    const thirdBag = {
      instanceId: 'bag_third',
      defId: 'carry.handbag.small' as const,
      skinId: 'bag_strawberry',
      ownerId: 'c1',
      location: { kind: 'home_storage' as const, containerId: 'wardrobe' as const },
    };
    const withThird = { ...state, bags: [...state.bags, thirdBag] };
    const hangThird = moveBagInState(
      withThird,
      'bag_third',
      { kind: 'home_rack', mapId: 'home', rackId: 'home_bag_rack' },
      2000,
    );
    expect(hangThird.ok).toBe(false);
    if (!hangThird.ok) expect(hangThird.code).toBe('RACK_FULL');

    expect(withThird.bags.filter(b => b.location.kind === 'home_rack')).toHaveLength(2);
    expect(bagStacks(withThird, STARTER_TOTE_ID)).toEqual([
      expect.objectContaining({ itemKind: 'pantry', sku: 'apple', quantity: 2 }),
    ]);
  });

  it('手持物装备/换手/卸下、左包右手持并发、setOutfit 禁改主角包/魔杖、MAX_BAGS 扣款前拦截', () => {
    const save = freshSave(content);
    save.inventory.coins = 500;

    // 购买新增草莓包与蝴蝶魔法棒
    apply(save, { type: 'buy', kind: 'item', id: 'bag_strawberry' }, content);
    apply(save, { type: 'buy', kind: 'item', id: 'wand_butterfly' }, content);

    const physAfterBuy = physicalOfSave(save);
    const strawberryBag = physAfterBuy.bags.find((b) => b.skinId === 'bag_strawberry');
    expect(strawberryBag).toBeDefined();
    expect(strawberryBag?.location).toEqual({ kind: 'home_storage', containerId: 'wardrobe' });

    // 左手装备草莓包 + 右手拿蝴蝶魔法棒 + 背部背双肩包同时生效
    apply(save, { type: 'equipBag', bagId: strawberryBag!.instanceId, slot: 'left_hand', allowedSourceLocations: ['home_storage'] }, content);
    apply(save, { type: 'equipHandheld', itemId: 'wand_butterfly', slot: 'right_hand' }, content);
    apply(save, { type: 'equipBag', bagId: STARTER_BACKPACK_ID, slot: 'back', allowedSourceLocations: ['home_rack'] }, content);

    const eqView = equippedBagsViewOfSave(save);
    expect(eqView.leftHandBag?.skinId).toBe('bag_strawberry');
    expect(eqView.rightHandheldId).toBe('wand_butterfly');
    expect(eqView.backBag?.instanceId).toBe(STARTER_BACKPACK_ID);

    // 尝试用旧 setOutfit 改主角的 bag/wand：被强制镜像拦截，不能与 physical 分叉
    apply(
      save,
      { type: 'setOutfit', subject: 'self', outfit: { ...save.profile.outfit, bag: 'bag_none', wand: 'wand_none' } },
      content,
    );
    expect(save.profile.outfit.bag).toBe('bag_strawberry');
    expect(save.profile.outfit.wand).toBe('wand_butterfly');

    // 右手已满时换手被拒绝；放下手持物后可成功换手
    expect(() => apply(save, { type: 'swapHandItem', fromSlot: 'left_hand' }, content)).toThrow();
    apply(save, { type: 'unequipHandheld', slot: 'right_hand', itemId: 'wand_butterfly' }, content);
    expect(equippedBagsViewOfSave(save).rightHandheldId).toBeNull();

    apply(save, { type: 'swapHandItem', fromSlot: 'left_hand' }, content);
    expect(equippedBagsViewOfSave(save).rightHandBag?.skinId).toBe('bag_strawberry');
    expect(equippedBagsViewOfSave(save).leftHandBag).toBeUndefined();

    // 手持物纯函数测试：未拥有不可装备
    const resUnowned = equipHandheldInState(physicalOfSave(save), 'handheld_star_lantern', 'left_hand', { ownedItems: ['wand_butterfly'] });
    expect(resUnowned.ok).toBe(false);
    const resOwned = equipHandheldInState(physicalOfSave(save), 'wand_butterfly', 'left_hand', { ownedItems: ['wand_butterfly'] });
    expect(resOwned.ok).toBe(true);
    if (resOwned.ok) {
      const resOff = unequipHandheldInState(resOwned.next, 'left_hand');
      expect(resOff.ok).toBe(true);
    }

    // 达到 MAX_BAGS = 48 时，再买新包在扣款前失败且星光币零损失
    const phys = physicalOfSave(save);
    const extraNeeded = MAX_BAGS - phys.bags.length;
    for (let i = 0; i < extraNeeded; i++) {
      phys.bags.push({
        instanceId: `bag_pad_${i}`,
        defId: 'carry.handbag.small',
        ownerId: save.profile.characterId,
        location: { kind: 'home_storage', containerId: 'wardrobe' },
      });
    }
    save.inventory.physical = phys;
    const coinsBefore = save.inventory.coins;
    expect(() => apply(save, { type: 'buy', kind: 'item', id: 'bag_butterfly' }, content)).toThrow();
    expect(save.inventory.coins).toBe(coinsBefore);
  });

  it('玄关 2 挂钩 SVG 直接渲染挂着的包且无数字角标，衣柜分类 + 二级菜单 + HUD 去远程装备', () => {
    const save = freshSave(content);
    const hooks = homeRackHookSlotsOfSave(save);
    const rackSvg = renderHomeBagRackInnerSVG(hooks, 0);
    expect(rackSvg).toContain('data-rack-hook="0"');
    expect(rackSvg).toContain('data-rack-hook="1"');
    expect(rackSvg).toContain('stroke-dasharray="3.5 2.5"');
    // 禁止旧绿色圆角数字角标
    expect(rackSvg).not.toContain('fill="#10B981"');

    // 55 号：新增 top/bottom/outerwear 独立槽位，发型与发色仍收口为星光美容院服务（无直接改头发入口）
    expect(WARDROBE_CATS.map((c) => c.id)).toEqual([
      'dress',
      'top',
      'bottom',
      'outerwear',
      'shoes',
      'gloves',
      'accessory',
      'bags',
      'handhelds',
      'makeup',
    ]);

    const fakeGame = { s: save, content } as unknown as Game;
    const noop = () => {};
    const commonHandlers = {
      game: fakeGame,
      targetId: 'builtin:wardrobe',
      titleEn: 'Wardrobe',
      titleZh: '我的衣柜',
      worldX: -198,
      worldY: 120,
      onSelectCat: noop,
      onSelectItem: noop,
      onEquipStandardItem: noop,
      onUnequipStandardSlot: noop,
      onEquipBag: noop,
      onUnequipBagToWardrobe: noop,
      onSwapHand: noop,
      onEquipHandheld: noop,
      onUnequipHandheld: noop,
      onStartGarmentDrag: noop,
      onListenNoun: noop,
    };

    withMinimalDocumentStub(() => {
      let removed: string | undefined;
      const dress = buildWardrobePanelConfig({
        ...commonHandlers, activeCat: 'dress', selectedItemKey: save.profile.outfit.dress,
        onUnequipStandardSlot: (_slot, empty) => { removed = empty; },
      });
      expect(dress.items?.length).toBeGreaterThan(0);
      expect(typeof dress.items?.[0].icon).toBe('function');
      expect(dress.actions).toHaveLength(0);
      expect(dress.showCloseButton).toBe(true);
      expect(dress.moreZh).toBe('查看更多');
      dress.itemSubmenu?.actions.find(a => a.id.startsWith('takeoff_'))?.onClick();
      expect(removed).toBe('dress_none');
      // 小衣柜只挂一件同款上装，色板只能选择免费色与确实买过的颜色。
      const paid = 'top_petal_collar_p14';
      const free = 'top_petal_collar_p19';
      save.inventory.ownedItems.push(paid);
      const palette = buildWardrobePanelConfig({
        ...commonHandlers, activeCat: 'top', selectedItemKey: paid,
      });
      expect(palette.items?.filter(i => i.dataAttrs?.['data-bw-geo'] === 'top_petal_collar').map(i => i.id)).toEqual([paid]);
      expect(palette.itemSubmenu?.actions.map(a => a.id)).toEqual(['wear_' + paid]);
      const colors = document.createElement('div');
      expect(palette.bodyAdapter).toBeTypeOf('function');
      palette.bodyAdapter!(colors);
      const choices = Array.from(colors.children[0].children);
      expect(choices.map(choice => choice.getAttribute('data-wb-swatch'))).toEqual([paid, free]);
      expect(choices.map(choice => choice.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
      expect(choices.every(choice => choice.getAttribute('data-owned') === 'true')).toBe(true);
      expect(choices.every(choice => !!choice.getAttribute('aria-label'))).toBe(true);
      const footwear = buildWardrobePanelConfig({
        ...commonHandlers, targetId: 'builtin:entryway_shoe_cabinet', activeCat: 'shoes',
      });
      expect(footwear.tabs).toBeUndefined();
      expect(footwear.itemsPerPage).toBe(8);
      expect(footwear.items?.every(i => ['shoes', 'socks'].includes(i.dataAttrs!['data-item-slot']))).toBe(true);
      // Acc 页签只含 crown / wings，绝不含 bag / wand / none
      const accCfg = buildWardrobePanelConfig({ ...commonHandlers, activeCat: 'accessory', selectedItemKey: null });
      expect((accCfg.items ?? []).length).toBeGreaterThan(0);
      for (const item of accCfg.items ?? []) {
        expect(item.id).not.toMatch(/_none$/);
        expect(item.id).not.toMatch(/^(bag_|wand_|handheld_)/);
      }

      // Bags 页签选中挂在玄关的包：展开 itemSubmenu 且阻断远程装备提示
      const bagsCfg = buildWardrobePanelConfig({
        ...commonHandlers,
        activeCat: 'bags',
        selectedItemKey: `bag:${STARTER_TOTE_ID}`,
      });
      expect(bagsCfg.itemSubmenu).toBeTruthy();
      expect(bagsCfg.itemSubmenu?.hintEn).toMatch(/Entryway Bag Rack/i);
      expect(bagsCfg.itemSubmenu?.actions).toHaveLength(0);

      // Hands 页签选中星星魔杖：展开左右手拿起二级菜单
      const handsCfg = buildWardrobePanelConfig({
        ...commonHandlers,
        activeCat: 'handhelds',
        selectedItemKey: 'wand_star',
      });
      expect(handsCfg.itemSubmenu?.actions.map((a) => a.en)).toEqual([
        'Hold in Left Hand',
        'Hold in Right Hand',
      ]);
    });

    // HUD bagsPanel.ts 不再包含远程玄关挂架装备或远程脱包按钮
    const bagsPanelSrc = readFileSync(resolve(__dirname, '../../../src/activities/inventory/bagsPanel.ts'), 'utf8');
    expect(bagsPanelSrc).not.toContain('Bags at Home Rack');
    expect(bagsPanelSrc).not.toContain('Take Off');
    expect(bagsPanelSrc).not.toContain('Wear Backpack');
  });
});
