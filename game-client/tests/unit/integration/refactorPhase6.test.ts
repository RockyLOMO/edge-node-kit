import { describe, expect, it } from 'vitest';
import { loadContent } from '../../helpers';
import { BAKERY_MENU, HAIR_SALON_SERVICES } from '../../../src/core/inventory/shopCatalog';
import { BUILDINGS, renderTownSVG } from '../../../src/renderers/town/buildings';
import { renderShopStationArt } from '../../../src/renderers/service/shopArt';
import { BOUTIQUE_STATIONS } from '../../../src/core/scene/boutique/boutiqueMap';
import { boutiqueStationSvg } from '../../../src/renderers/boutique/boutiqueScene';
import { boutiqueWindowLooks } from '../../../src/core/scene/boutique/windowLooks';
import { rackOf } from '../../../src/core/interaction/tryOn';
import { applyAction, createNewSave } from '../../../src/core/rules';
import { sumWallet } from '../../../src/core/economy/currency';

describe('Phase 6: 闪亮理发店、魔法服饰店、活房间面包房与小镇地图集成', () => {
  const content = loadContent();

  it('理发店 10 项服务与面包房 7 款常驻甜点定价符合规格，小镇地图包含现行新店铺入口且不含退役 salon', () => {
    expect(HAIR_SALON_SERVICES).toHaveLength(10);
    expect(HAIR_SALON_SERVICES.find((s) => s.id === 'wash_bubble')?.price).toBe(4);
    expect(HAIR_SALON_SERVICES.find((s) => s.id === 'dye_rainbow')?.price).toBe(12);
    expect(BAKERY_MENU).toHaveLength(7);
    expect(BAKERY_MENU.find((m) => m.id === 'pink_donut')?.price).toBe(4);
    expect(BAKERY_MENU.find((m) => m.id === 'donut_box')?.price).toBe(14);

    const scenes = BUILDINGS.map((b) => b.scene);
    expect(scenes).toEqual(expect.arrayContaining(['supermarket', 'hair_salon', 'boutique', 'bakery', 'shop', 'home']));
    expect(scenes).not.toContain('salon');
    expect(content.scene('salon')).toBeUndefined();
    expect(content.scene('hair_salon')).toBeTruthy();
    expect(content.scene('boutique')).toBeTruthy();

    const svg = renderTownSVG(content, {
      open: ['home', 'supermarket', 'hair_salon', 'boutique', 'bakery', 'shop', 'album', 'english'],
      locks: {},
      soon: [],
      busy: [],
      found: [],
      language: 'en-zh',
      puzzleState: 'new',
    });
    expect(svg).toContain('data-scene="supermarket"');
    expect(svg).toContain('data-scene="hair_salon"');
    expect(svg).toContain('data-scene="boutique"');
    expect(svg).toContain('data-scene="bakery"');
    expect(svg).not.toContain('data-scene="salon"');
  });

  it('理发店 / 服饰店 / 面包房结账与打工找零均满足钱包守恒并正确发放物品与工资', () => {
    const save = createNewSave(
      { characterId: 'p6_c1', nickname: '小莓', appearance: { skin: 'peach', eyes: 'violet' }, outfit: {}, petKind: 'cat', petName: '小橘', themeId: 'strawberry' },
      content,
      1000,
    );
    // 1. 魔法服饰店购买紫色裙子 (15 币)，付 20 币找零 5 币
    applyAction(
      save,
      {
        type: 'checkoutPurchase',
        orderId: 'btq-1',
        total: 15,
        paid: { 20: 1 },
        goods: [{ kind: 'item', id: 'dress_purple', qty: 1 }],
      },
      content,
      { now: 2000, journal: [] },
    );
    expect(save.inventory.ownedItems).toContain('dress_purple');
    expect(save.inventory.coins).toBe(45);
    expect(sumWallet(save.inventory.wallet)).toBe(45);

    // 2. 闪亮理发店打工找零赚取 Lv.1 工资（6–8 币）
    const beforeCoins = save.inventory.coins;
    applyAction(
      save,
      {
        type: 'checkoutWork',
        orderId: 'hair-work-1',
        shop: 'hair_salon',
        dimension: 'math_shop',
        attempt: { independent: true, hintsUsed: 0, elapsedSec: 12 },
      },
      content,
      { now: 3000, journal: [] },
    );
    const earned = save.inventory.coins - beforeCoins;
    expect(earned).toBeGreaterThanOrEqual(6);
    expect(earned).toBeLessThanOrEqual(8);
    expect(sumWallet(save.inventory.wallet)).toBe(save.inventory.coins);
  });

  it('扩展玩法：14 组实景货架 SVG 完整渲染、星光手机每日零花钱 +15 币按日幂等守恒', () => {
    // renderShopStationArt 现登记超市 / 美容院 / 面包房 10 组货架
    const pairs: Array<[string, string]> = [
      ['supermarket', 'produce'],
      ['supermarket', 'meat'],
      ['supermarket', 'seafood'],
      ['supermarket', 'dairy'],
      ['hair_salon', 'wash'],
      ['hair_salon', 'style'],
      ['hair_salon', 'dye_clip'],
      ['bakery', 'display'],
      ['bakery', 'bake'],
      ['bakery', 'table'],
    ];
    for (const [shopId, stationId] of pairs) {
      const art = renderShopStationArt(shopId, stationId, 'Test', '测试', '#EC4899');
      expect(art, `${shopId}:${stationId}`).toBeTruthy();
      expect(art).toContain('Test');
    }

    // 时尚馆 boutique 已迁为沉浸式场景（不走 shopStage / shopArt）：按 scenes/boutique/boutique.ts 同源取物核对 4 组实景货架 SVG
    const boutiqueSave = createNewSave(
      { characterId: 'p6_boutique_art', nickname: '小莓', appearance: { skin: 'peach', eyes: 'violet' }, outfit: {}, petKind: 'cat', petName: '小橘', themeId: 'strawberry' },
      content,
      1500,
    );
    const looks = boutiqueWindowLooks(boutiqueSave, content);
    const allItems = content.raw.items.items.filter((item) => !item.none);
    for (const id of ['tops', 'bags', 'accessories', 'makeup']) {
      const p = BOUTIQUE_STATIONS.find((station) => station.id === id)!;
      expect(p, id).toBeDefined();
      const row = p.kind === 'gown' ? 'gowns' : p.id;
      const items = allItems.filter((item) => rackOf(item) === row);
      const choices = items.filter((item, i) => !i || !item.geometryId || item.geometryId !== items[i - 1].geometryId);
      expect(choices.length, `boutique:${id} 货架有真实商品`).toBeGreaterThan(0);
      const art = boutiqueStationSvg(p, p.id === 'gown2' ? choices.slice(3) : choices, content, looks);
      expect(art, `boutique:${id}`).toBeTruthy();
      expect(art.length, `boutique:${id} 完整美术非空壳`).toBeGreaterThan(500);
      expect(art, `boutique:${id} 带本站英文标牌`).toContain(p.en.replaceAll('&', '&amp;'));
      expect(art, `boutique:${id} 无缺图占位`).not.toContain('art-missing');
    }

    const save = createNewSave(
      { characterId: 'p6_pocket', nickname: '星宝', appearance: { skin: 'peach', eyes: 'violet' }, outfit: {}, petKind: 'rabbit', petName: '棉花糖', themeId: 'strawberry' },
      content,
      1000,
    );
    expect(save.inventory.coins).toBe(60);
    applyAction(save, { type: 'claimDailyPocketMoney', dayKey: '2026-12-07' }, content, { now: 2000, journal: [] });
    expect(save.inventory.coins).toBe(75);
    expect(sumWallet(save.inventory.wallet)).toBe(75);
    // 同一天重复领取应被幂等拒绝且余额不变
    expect(() =>
      applyAction(save, { type: 'claimDailyPocketMoney', dayKey: '2026-12-07' }, content, { now: 3000, journal: [] }),
    ).toThrow(/零花钱/);
    expect(save.inventory.coins).toBe(75);
    expect(sumWallet(save.inventory.wallet)).toBe(75);
  });
});
