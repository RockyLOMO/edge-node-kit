/**
 * 55 号 §7 / H-11：精品店 NPC 搭配订单（55-S）纯逻辑回归。
 * 覆盖：按 outfitTags 选连体或上下装、真实价格与旧档上限（超价筛掉不改价）、等级附加配件、预算 / 点单句、旧 dress 订单仍可完成、确定性 seed。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BOUTIQUE_ORDER_PRICE_CAPS,
  boutiqueOrderableTags,
  boutiqueOrderLevelOf,
  boutiqueStyleCompatible,
  boutiqueStylePools,
  generateBoutiqueWorkOrder,
  type BoutiqueOrderItem,
} from '../../../src/core/service/boutiqueOrder';

const ITEMS = (
  JSON.parse(readFileSync(new URL('../../../public/content/items.json', import.meta.url), 'utf8')) as {
    items: BoutiqueOrderItem[];
  }
).items;

const CUSTOMER = { npcId: 'anna', customerEn: 'Anna', customerZh: '安娜姐姐' };

const item = (over: Partial<BoutiqueOrderItem> & Pick<BoutiqueOrderItem, 'id' | 'slot' | 'price'>): BoutiqueOrderItem => ({
  en: over.id,
  zh: over.id,
  ...over,
});

describe('55 §7 精品店 outfitTags 订单', () => {
  it('真实目录：可下单标签覆盖全部风格；缺下装单边的风格（rainy）会从合法池借另一件，价格都在旧上限内', () => {
    const tags = boutiqueOrderableTags(ITEMS);
    for (const tag of ['everyday', 'explorer', 'pajama', 'party', 'princess', 'rainbow', 'rainy', 'school', 'sport', 'street']) {
      expect(tags, `标签 ${tag}`).toContain(tag);
    }
    const pools = boutiqueStylePools(ITEMS);
    for (const tag of tags) {
      const pool = pools.get(tag)!;
      expect(pool.dresses.length > 0 || pool.tops.length > 0 || pool.bottoms.length > 0, `${tag} 必须有本风格服饰`).toBe(true);
      for (const it of [...pool.dresses, ...pool.tops, ...pool.bottoms]) {
        expect(it.price, `${it.id} 必须在上限内`).toBeLessThanOrEqual(BOUTIQUE_ORDER_PRICE_CAPS.clothing);
        expect(it.outfitTags, `${it.id} 必须带标签`).toContain(tag);
      }
    }
  });

  it('连续 160 个 seed：连体和上下装都会出现好几种风格；价格与原目录一致，超上限的衣服永远不进订单', () => {
    const byId = new Map(ITEMS.map((it) => [it.id, it] as const));
    const tags = new Set<string>();
    const kinds = new Set<string>();
    const pools = boutiqueStylePools(ITEMS);
    let rainyOrders = 0;
    for (let i = 0; i < 160; i++) {
      const order = generateBoutiqueWorkOrder({ ...CUSTOMER, items: ITEMS, level: 1, seed: `btq-${i}` });
      expect(order.items.length, `seed ${i}: 主件数`).toBeGreaterThan(0);
      expect(order.styleTag, `seed ${i}: 必须有风格标签`).not.toBeNull();
      expect(order.orderKind, `seed ${i}: 必须是连体或上下装`).not.toBe('fallback');
      tags.add(order.styleTag!);
      kinds.add(order.orderKind);
      if (order.styleTag === 'rainy') rainyOrders += 1;
      for (const it of order.items) {
        // 传入的是目录原对象：id / 价格 / 名称一字不改
        expect(byId.get(it.id), `${it.id} 在目录里`).toBeDefined();
        expect(it.price, `${it.id} 价格不被篡改`).toBe(byId.get(it.id)!.price);
        expect(it.price, `${it.id} 价格上限`).toBeLessThanOrEqual(BOUTIQUE_ORDER_PRICE_CAPS.clothing);
        expect(it.id, `${it.id} 超价旧裙不会出现`).not.toBe('dress_cloud_rainbow');
        expect(it.slot, `${it.id} 订单主件不含外套`).not.toBe('outerwear');
      }
      const stylePool = pools.get(order.styleTag!)!;
      if (order.orderKind === 'dress') {
        expect(order.items).toHaveLength(1);
        expect(order.items[0]!.slot).toBe('dress');
        expect(order.items[0]!.outfitTags).toContain(order.styleTag);
      } else {
        expect(order.items).toHaveLength(2);
        expect(order.items[0]!.slot).toBe('top');
        expect(order.items[1]!.slot).toBe('bottom');
        // 本风格有哪边，哪边就必须来自本风格标签；缺的那边才是借的
        if (stylePool.tops.length > 0) expect(order.items[0]!.outfitTags).toContain(order.styleTag);
        if (stylePool.bottoms.length > 0) expect(order.items[1]!.outfitTags).toContain(order.styleTag);
        expect(order.items.some((it) => it.outfitTags?.includes(order.styleTag!))).toBe(true);
      }
      const sum = order.items.reduce((s, it) => s + it.price, 0);
      expect(order.budget, `seed ${i}: 预算公式`).toBe(Math.ceil((sum + 5) / 5) * 5);
      expect(order.promptEn).toBe(`Can I have ${order.items.map((it) => it.en).join(' and ')}?`);
      for (const it of order.items) expect(order.promptZh).toContain(it.zh);
    }
    expect([...kinds].sort()).toEqual(['dress', 'separates']);
    expect(tags.size, '多种风格都有订单').toBeGreaterThanOrEqual(6);
    expect(rainyOrders, 'rainy 订单也能出现（上衣按 rainy 标签，下装借合法池）').toBeGreaterThan(0);
  });

  it('同 seed 完全可复现；不同 seed 不总是同一套', () => {
    const a = generateBoutiqueWorkOrder({ ...CUSTOMER, items: ITEMS, level: 2, seed: 'same-seed' });
    const b = generateBoutiqueWorkOrder({ ...CUSTOMER, items: ITEMS, level: 2, seed: 'same-seed' });
    expect(b).toEqual(a);
    const variants = new Set(Array.from({ length: 20 }, (_, i) => generateBoutiqueWorkOrder({ ...CUSTOMER, items: ITEMS, level: 2, seed: `v-${i}` }).items.map((it) => it.id).join('+')));
    expect(variants.size).toBeGreaterThan(3);
  });

  it('等级附加：L1 只点主件，L2 加一件包 / 手持物（≤26），L3 再加一件鞋袜配饰（≤24）', () => {
    expect(boutiqueOrderLevelOf(0)).toBe(1);
    expect(boutiqueOrderLevelOf(1)).toBe(1);
    expect(boutiqueOrderLevelOf(2)).toBe(2);
    expect(boutiqueOrderLevelOf(3)).toBe(3);
    expect(boutiqueOrderLevelOf(99)).toBe(3);
    for (let i = 0; i < 12; i++) {
      const l1 = generateBoutiqueWorkOrder({ ...CUSTOMER, items: ITEMS, level: 1, seed: `lv-${i}` });
      expect(l1.items).toHaveLength(l1.orderKind === 'dress' ? 1 : 2);
      const l2 = generateBoutiqueWorkOrder({ ...CUSTOMER, items: ITEMS, level: 2, seed: `lv-${i}` });
      expect(l2.items).toHaveLength(l1.items.length + 1);
      const acc = l2.items[l2.items.length - 1]!;
      expect(['bag', 'wand']).toContain(acc.slot);
      expect(acc.price).toBeLessThanOrEqual(26);
      const l3 = generateBoutiqueWorkOrder({ ...CUSTOMER, items: ITEMS, level: 3, seed: `lv-${i}` });
      expect(l3.items).toHaveLength(l1.items.length + 2);
      const shoe = l3.items[l3.items.length - 1]!;
      expect(['shoes', 'socks', 'gloves', 'crown', 'wings']).toContain(shoe.slot);
      expect(shoe.price).toBeLessThanOrEqual(24);
      // 同 seed 下三级的主件相同（等级只在主件后追加，不改主件选择）
      expect(l2.items.slice(0, l1.items.length).map((it) => it.id)).toEqual(l1.items.map((it) => it.id));
      expect(l1.styleTag).toBe(l2.styleTag);
      expect(l1.orderKind).toBe(l2.orderKind);
    }
  });

  it('超旧档上限的物品直接筛掉、不改价格：只有超价裙的标签不接单，混入便宜上衣下装后按上下装接单', () => {
    const expensiveDress = item({ id: 'dress_pricey', slot: 'dress', price: 31, en: 'pricey dress', zh: '贵裙子', outfitTags: ['party'] });
    const cheapTop = item({ id: 'top_ok', slot: 'top', price: 10, en: 'ok top', zh: '上衣', outfitTags: ['party'] });
    const cheapBottom = item({ id: 'bottom_ok', slot: 'bottom', price: 10, en: 'ok pants', zh: '裤装', outfitTags: ['party'] });
    // 只有超价裙时该标签不可下单；不把它改价成 30，也不接单
    expect(boutiqueOrderableTags([expensiveDress])).toEqual([]);
    const pool = boutiqueStylePools([expensiveDress])!;
    expect(pool.get('party')).toBeUndefined();
    // 加进便宜上下装：只有上下装可下单，超价裙仍在池里被筛掉
    const pool2 = boutiqueStylePools([expensiveDress, cheapTop, cheapBottom]);
    expect(pool2.get('party')!.dresses).toEqual([]);
    expect(pool2.get('party')!.tops.map((it) => it.id)).toEqual(['top_ok']);
    expect(pool2.get('party')!.bottoms.map((it) => it.id)).toEqual(['bottom_ok']);
    for (let i = 0; i < 12; i++) {
      const order = generateBoutiqueWorkOrder({ ...CUSTOMER, items: [expensiveDress, cheapTop, cheapBottom], level: 1, seed: `cap-${i}` });
      expect(order.orderKind).toBe('separates');
      expect(order.styleTag).toBe('party');
      expect(order.items.map((it) => it.id)).toEqual(['top_ok', 'bottom_ok']);
      expect(order.items.every((it) => it.price === 10)).toBe(true);
    }
    // 原数组里的价格没被改
    expect(expensiveDress.price).toBe(31);
  });

  it('旧 dress 任务仍可完成：带标签的旧裙（≤30）会作为连体订单出现，点单句和价格用原值', () => {
    let sawDress = false;
    for (let i = 0; i < 60 && !sawDress; i++) {
      const order = generateBoutiqueWorkOrder({ ...CUSTOMER, items: ITEMS, level: 1, seed: `legacy-${i}` });
      if (order.orderKind !== 'dress') continue;
      sawDress = true;
      const dress = order.items[0]!;
      expect(dress.slot).toBe('dress');
      expect(dress.price).toBeGreaterThan(0);
      expect(dress.price).toBeLessThanOrEqual(30);
      expect(order.promptEn).toBe(`Can I have ${dress.en}?`);
    }
    expect(sawDress, '旧 dress 订单仍应存在').toBe(true);
  });

  it('没有标签的旧池退回旧行为；空池返回空单不抛错', () => {
    const legacy = [
      item({ id: 'dress_old', slot: 'dress', price: 15, en: 'old dress', zh: '旧裙子' }),
      item({ id: 'top_old', slot: 'top', price: 10 }),
      item({ id: 'bottom_old', slot: 'bottom', price: 10, en: 'old pants', zh: '旧裤子' }),
    ];
    const order = generateBoutiqueWorkOrder({ ...CUSTOMER, items: legacy, level: 1, seed: 'legacy-fallback' });
    expect(order.styleTag).toBeNull();
    expect(order.orderKind).not.toBe('fallback');
    expect(order.items.length).toBeGreaterThan(0);
    const empty = generateBoutiqueWorkOrder({ ...CUSTOMER, items: [], level: 3, seed: 'empty' });
    expect(empty.items).toEqual([]);
    expect(empty.budget).toBe(0);
    expect(empty.promptEn).toBe('');
  });

  it('边界：没有有效主件时不允许配饰订单（空池 / 只有配饰 / 主件超价或 none）', () => {
    const bag = item({ id: 'bag_a', slot: 'bag', price: 20, en: 'bag', zh: '包', outfitTags: ['party'] });
    const shoes = item({ id: 'shoes_a', slot: 'shoes', price: 18, en: 'shoes', zh: '鞋', outfitTags: ['party'] });
    const accessoryOnly = [bag, shoes];
    expect(boutiqueOrderableTags(accessoryOnly)).toEqual([]);
    for (const level of [1, 2, 3] as const) {
      const order = generateBoutiqueWorkOrder({ ...CUSTOMER, items: accessoryOnly, level, seed: `acc-only-${level}` });
      expect(order.items).toEqual([]);
      expect(order.budget).toBe(0);
      expect(order.promptEn).toBe('');
      expect(order.promptZh).toBe('');
      expect(order.styleTag).toBeNull();
      expect(order.orderKind).toBe('fallback');
      expect(order.level).toBe(level);
    }
    // 主件全部超价 / none 时同样不形成订单，配饰不能单独成单
    const tooExpensiveDress = item({ id: 'dress_big', slot: 'dress', price: 31, outfitTags: ['party'] });
    const hiddenDress = item({ id: 'dress_none_x', slot: 'dress', price: 0, none: true, outfitTags: ['party'] });
    for (const items of [[tooExpensiveDress, bag, shoes], [hiddenDress, bag, shoes]]) {
      const order = generateBoutiqueWorkOrder({ ...CUSTOMER, items, level: 3, seed: 'acc-no-main' });
      expect(order.items).toEqual([]);
      expect(order.budget).toBe(0);
      expect(order.promptEn).toBe('');
      expect(order.styleTag).toBeNull();
    }
  });

  it('边界：外套不进入搭配订单主件池；只有外套的标签不接单，订单里永远不会出现外套', () => {
    const outerOnly = item({ id: 'outer_cape', slot: 'outerwear', price: 18, en: 'cape', zh: '斗篷', outfitTags: ['cape'] });
    const bag = item({ id: 'bag_x', slot: 'bag', price: 20, en: 'bag', zh: '包', outfitTags: ['cape'] });
    expect(boutiqueStylePools([outerOnly]).get('cape')).toBeUndefined();
    expect(boutiqueOrderableTags([outerOnly, bag])).toEqual([]);
    const empty = generateBoutiqueWorkOrder({ ...CUSTOMER, items: [outerOnly, bag], level: 3, seed: 'outer-only' });
    expect(empty.items).toEqual([]);
    expect(empty.promptEn).toBe('');

    const dress = item({ id: 'dress_party', slot: 'dress', price: 20, en: 'party dress', zh: '礼服', outfitTags: ['party'] });
    const outerParty = item({ id: 'outer_party', slot: 'outerwear', price: 18, en: 'party cape', zh: '礼服斗篷', outfitTags: ['party'] });
    const pool = boutiqueStylePools([dress, outerParty]);
    expect(pool.get('party')!.dresses.map((it) => it.id)).toEqual(['dress_party']);
    expect(boutiqueOrderableTags([dress, outerParty])).toEqual(['party']);
    for (let i = 0; i < 12; i++) {
      const order = generateBoutiqueWorkOrder({ ...CUSTOMER, items: [dress, outerParty], level: 3, seed: `outer-mixed-${i}` });
      expect(order.items.some((it) => it.slot === 'outerwear'), `seed ${i}: 订单不应含外套`).toBe(false);
      expect(order.items[0]!.id).toBe('dress_party');
    }
  });

  it('边界：单侧风格只在共享 outfitTags 的合法池里借互补件，超价 / 不兼容 / 仅有风格标签的单件都不借', () => {
    const topRainy = item({ id: 'top_rainy', slot: 'top', price: 10, en: 'rainy top', zh: '雨天上衣', outfitTags: ['rainy', 'everyday'] });
    const bottomEveryday = item({ id: 'bottom_everyday', slot: 'bottom', price: 12, en: 'everyday pants', zh: '日常裤', outfitTags: ['everyday'] });
    const bottomSport = item({ id: 'bottom_sport', slot: 'bottom', price: 10, en: 'sport shorts', zh: '运动短裤', outfitTags: ['sport'] });
    const bottomExpensive = item({ id: 'bottom_pricey', slot: 'bottom', price: 31, en: 'pricey pants', zh: '贵裤子', outfitTags: ['everyday'] });
    const items = [topRainy, bottomEveryday, bottomSport, bottomExpensive];
    // rainy 借 everyday 下装；共享标签 everyday 本身也因 top+bottom 完整而可下单（两标签都指向同一对兼容件）
    expect(boutiqueOrderableTags(items)).toEqual(['everyday', 'rainy']);
    expect(boutiqueOrderableTags([topRainy, bottomSport, bottomExpensive], 30)).toEqual([]);
    const seenTags = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const order = generateBoutiqueWorkOrder({ ...CUSTOMER, items, level: 1, seed: `compat-${i}` });
      seenTags.add(order.styleTag ?? '');
      expect(order.orderKind).toBe('separates');
      expect(order.items.map((it) => it.id)).toEqual(['top_rainy', 'bottom_everyday']);
      expect(order.items[0]!.outfitTags).toContain('rainy');
      expect(order.items[1]!.outfitTags).toContain('everyday');
      expect(bottomExpensive.price).toBe(31);
    }
    expect([...seenTags].sort()).toEqual(['everyday', 'rainy']);

    // 单边主件里混入没有任何兼容互补件的同风格件：只从有兼容配对的主件里抽
    const topRainyOnly = item({ id: 'top_rainy_only', slot: 'top', price: 10, outfitTags: ['rainy'] });
    const topRainyEveryday = item({ id: 'top_rainy_everyday', slot: 'top', price: 10, outfitTags: ['rainy', 'everyday'] });
    expect(boutiqueOrderableTags([topRainyOnly, topRainyEveryday, bottomEveryday])).toEqual(['everyday', 'rainy']);
    for (let i = 0; i < 20; i++) {
      const order = generateBoutiqueWorkOrder({ ...CUSTOMER, items: [topRainyOnly, topRainyEveryday, bottomEveryday], level: 1, seed: `compat-pick-${i}` });
      expect(order.orderKind).toBe('separates');
      expect(order.items.map((it) => it.id)).toEqual(['top_rainy_everyday', 'bottom_everyday']);
    }
  });

  it('边界：单侧无可共享标签的配对不接单；有同风格连体时只接连体，不一致标签的旧衣也不会被硬凑', () => {
    const topRainyOnly = item({ id: 'top_rainy_only', slot: 'top', price: 10, outfitTags: ['rainy'] });
    const bottomSport = item({ id: 'bottom_sport', slot: 'bottom', price: 10, outfitTags: ['sport'] });
    const bag = item({ id: 'bag_x', slot: 'bag', price: 20 });
    expect(boutiqueStyleCompatible(topRainyOnly, bottomSport)).toBe(false);
    expect(boutiqueOrderableTags([topRainyOnly, bottomSport, bag])).toEqual([]);
    const noOrder = generateBoutiqueWorkOrder({ ...CUSTOMER, items: [topRainyOnly, bottomSport, bag], level: 3, seed: 'incompatible' });
    expect(noOrder.items).toEqual([]);
    expect(noOrder.budget).toBe(0);

    const dressRainy = item({ id: 'dress_rainy', slot: 'dress', price: 20, outfitTags: ['rainy'] });
    expect(boutiqueOrderableTags([topRainyOnly, bottomSport, dressRainy])).toEqual(['rainy']);
    for (let i = 0; i < 12; i++) {
      const order = generateBoutiqueWorkOrder({ ...CUSTOMER, items: [topRainyOnly, bottomSport, dressRainy], level: 1, seed: `dress-only-${i}` });
      expect(order.styleTag).toBe('rainy');
      expect(order.orderKind).toBe('dress');
      expect(order.items.map((it) => it.id)).toEqual(['dress_rainy']);
    }

    // 同一风格标签下同时有上衣和下装时天然兼容（共享 styleTag）
    const topParty = item({ id: 'top_party', slot: 'top', price: 10, outfitTags: ['party'] });
    const bottomParty = item({ id: 'bottom_party', slot: 'bottom', price: 10, outfitTags: ['party'] });
    expect(boutiqueOrderableTags([topParty, bottomParty])).toEqual(['party']);
    for (let i = 0; i < 8; i++) {
      const order = generateBoutiqueWorkOrder({ ...CUSTOMER, items: [topParty, bottomParty], level: 1, seed: `same-tag-${i}` });
      expect(order.orderKind).toBe('separates');
      expect(order.items.map((it) => it.id)).toEqual(['top_party', 'bottom_party']);
    }
  });

  it('边界：异常等级映射（负数 / 小数 / NaN / ±Infinity / 非数字）回退安全值并保持附加规则', () => {
    expect(boutiqueOrderLevelOf(-5)).toBe(1);
    expect(boutiqueOrderLevelOf(0.5)).toBe(1);
    expect(boutiqueOrderLevelOf(1.9)).toBe(1);
    expect(boutiqueOrderLevelOf(2)).toBe(2);
    expect(boutiqueOrderLevelOf(2.5)).toBe(2);
    expect(boutiqueOrderLevelOf(2.999)).toBe(2);
    expect(boutiqueOrderLevelOf(3)).toBe(3);
    expect(boutiqueOrderLevelOf(3.5)).toBe(3);
    expect(boutiqueOrderLevelOf(Number.NaN)).toBe(1);
    expect(boutiqueOrderLevelOf(Number.POSITIVE_INFINITY)).toBe(1);
    expect(boutiqueOrderLevelOf(Number.NEGATIVE_INFINITY)).toBe(1);
    expect(boutiqueOrderLevelOf('2' as unknown as number)).toBe(1);

    const abnormal = (level: number) =>
      generateBoutiqueWorkOrder({ ...CUSTOMER, items: ITEMS, level: level as 1 | 2 | 3, seed: 'abnormal-level' });
    const nanOrder = abnormal(Number.NaN);
    expect(nanOrder.level).toBe(1);
    expect(nanOrder.items.some((it) => it.slot === 'bag' || it.slot === 'wand')).toBe(false);
    expect(abnormal(Number.POSITIVE_INFINITY).level).toBe(1);
    expect(abnormal(Number.POSITIVE_INFINITY).items.some((it) => it.slot === 'bag' || it.slot === 'wand')).toBe(false);
    // 有限小数按区间归档：2.5 → L2（附一件包/手持物），3.5 → L3（再加鞋袜配饰）
    const twoHalf = abnormal(2.5);
    expect(twoHalf.level).toBe(2);
    expect(twoHalf.items.some((it) => it.slot === 'bag' || it.slot === 'wand')).toBe(true);
    expect(twoHalf.items.some((it) => ['shoes', 'socks', 'gloves', 'crown', 'wings'].includes(it.slot))).toBe(false);
    const threeHalf = abnormal(3.5);
    expect(threeHalf.level).toBe(3);
    expect(threeHalf.items.some((it) => ['shoes', 'socks', 'gloves', 'crown', 'wings'].includes(it.slot))).toBe(true);
  });
});
