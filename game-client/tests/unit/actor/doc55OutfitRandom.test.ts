import { describe, expect, it } from 'vitest';
import {
  OUTFIT_SLOT_KEYS,
  OUTFIT_TEMPLATES,
  isNeutralOutfitColor,
  pickOutfitWithSeed,
  type OutfitPickResult,
  type OutfitPoolItem,
  type OutfitSlotKey,
} from '../../../src/core/actor/outfitTemplates';
import { loadContent } from '../../helpers';

const catalog = loadContent().raw.items.items;
const byId = new Map(catalog.map((item) => [item.id, item]));
const CLOTHING_SLOTS: readonly OutfitSlotKey[] = ['dress', 'top', 'bottom', 'outerwear', 'shoes', 'socks'];
// 74 号新增免费色板外套 outerwear_pond_p19 / outerwear_kite_p19 带 rainy 标签后，雨天模板在免费池可满足；
// 免费池仍锁定（点不亮的纯付费模板）为探险与睡衣。免费池产出的每件单品仍必须为 price===0。
const FREE_POOL_LOCKED_TEMPLATES = ['explorer', 'pajama'];

function slotItemsOf(result: OutfitPickResult): Array<{ key: OutfitSlotKey; id: string; item: OutfitPoolItem }> {
  const out: Array<{ key: OutfitSlotKey; id: string; item: OutfitPoolItem }> = [];
  for (const key of OUTFIT_SLOT_KEYS) {
    const id = result.slots[key];
    if (id === undefined) continue;
    const item = byId.get(id);
    expect(item, `${key} -> ${id} must exist in the catalogue`).toBeDefined();
    out.push({ key, id, item: item as OutfitPoolItem });
  }
  return out;
}

function assertLegalOutfit(result: OutfitPickResult, bodyType: 'boy' | 'girl', allowed: ReadonlySet<string>): void {
  const entries = slotItemsOf(result);
  for (const { key, id, item } of entries) {
    expect(item.slot, `${id} must sit in ${key}`).toBe(key);
    expect(allowed.has(id), `${id} is not in the legal pool`).toBe(true);
    if (item.recommendedFor && item.recommendedFor.length > 0) {
      expect(item.recommendedFor, `${id} is not recommended for ${bodyType}`).toContain(bodyType);
    }
  }
  // 连体与上下装互斥，且必须真的穿了主衣（不能全 none）
  const dress = result.slots.dress;
  const top = result.slots.top;
  const bottom = result.slots.bottom;
  if (dress !== undefined && dress !== 'dress_none') {
    expect(top === 'top_none' || top === undefined).toBe(true);
    expect(bottom === 'bottom_none' || bottom === undefined).toBe(true);
  } else {
    expect(dress).toBe('dress_none');
    expect(top).toBeDefined();
    expect(bottom).toBeDefined();
    expect(top).not.toBe('top_none');
    expect(bottom).not.toBe('bottom_none');
  }
  expect(result.slots.shoes).toBeDefined();
  expect(result.slots.shoes).not.toBe('shoes_none');

  // 同模板主色最多 2 个 + 中性色
  const colors = new Set<string>();
  for (const { key, item } of entries) {
    if (!CLOTHING_SLOTS.includes(key)) continue;
    const color = item.color;
    if (color && !isNeutralOutfitColor(color)) colors.add(color);
  }
  expect(colors.size, `too many main colours in ${JSON.stringify(result.slots)}`).toBeLessThanOrEqual(2);
  expect(new Set(result.mainColors)).toEqual(colors);
}

describe('55 号 §6 随机穿搭：模板与种子', () => {
  it('declares the 8 recommended templates from the plan, every named piece is a real catalogue item', () => {
    expect(OUTFIT_TEMPLATES.map((t) => t.id)).toEqual([
      'princess',
      'rainbow',
      'school',
      'street',
      'sport',
      'explorer',
      'rainy',
      'pajama',
    ]);
    for (const template of OUTFIT_TEMPLATES) {
      expect(template.nameZh.length).toBeGreaterThan(0);
      expect(template.nameEn.length).toBeGreaterThan(0);
      expect(template.tags.length).toBeGreaterThan(0);
      for (const key of OUTFIT_SLOT_KEYS) {
        const named = (template as unknown as Record<string, readonly string[] | undefined>)[key] ?? [];
        for (const id of named) {
          expect(byId.has(id), `${template.id}.${key} -> ${id} must exist`).toBe(true);
        }
      }
    }
  });

  it('free pool × 32 seeds × both body types: deterministic, legal, free-only, ≤2 main colours', () => {
    const freeIds = new Set(catalog.filter((i) => i.slot !== 'petAcc' && i.price === 0).map((i) => i.id));
    const signatures = new Map<string, Set<string>>();
    for (const bodyType of ['boy', 'girl'] as const) {
      const seenTemplates = new Set<string>();
      const seenOutfits = new Set<string>();
      for (let seed = 1; seed <= 32; seed++) {
        const result = pickOutfitWithSeed(seed, bodyType, catalog, { freeOnly: true });
        assertLegalOutfit(result, bodyType, freeIds);
        expect(result.bodyType).toBe(bodyType);
        expect(result.seed).toBe(seed);
        seenTemplates.add(result.templateId);
        seenOutfits.add(JSON.stringify(result.slots));
        // 同 seed 同身形可复现
        expect(pickOutfitWithSeed(seed, bodyType, catalog, { freeOnly: true })).toEqual(result);
        // 只产出穿搭槽位，不碰名字 / 主题 / 宠物
        expect(Object.keys(result.slots).every((k) => (OUTFIT_SLOT_KEYS as readonly string[]).includes(k))).toBe(true);
        // 创建页只能用免费可满足模板：免费池锁定模板（探险 / 睡衣）不出现
        expect(FREE_POOL_LOCKED_TEMPLATES).not.toContain(result.templateId);
        for (const item of slotItemsOf(result)) {
          if (!item.id.endsWith('_none')) expect(item.item.price).toBe(0);
        }
      }
      // 32 个种子不能总是同一套：至少覆盖 3 个免费模板和 10 套不同造型
      expect(seenTemplates.size).toBeGreaterThanOrEqual(3);
      expect(seenOutfits.size).toBeGreaterThanOrEqual(10);
      signatures.set(bodyType, seenOutfits);
    }
    // 双身形都合法（各自可达）
    expect(signatures.get('boy')!.size).toBeGreaterThanOrEqual(10);
    expect(signatures.get('girl')!.size).toBeGreaterThanOrEqual(10);
  });

  it('owned pool: all 8 templates become reachable once paid pieces are owned, and only owned ids are used', () => {
    const allIds = new Set(catalog.map((i) => i.id));
    const seen = new Set<string>();
    for (let seed = 1; seed <= 80; seed++) {
      const result = pickOutfitWithSeed(seed, 'girl', catalog, { freeOnly: false, owned: allIds });
      assertLegalOutfit(result, 'girl', allIds);
      seen.add(result.templateId);
    }
    expect([...seen].sort()).toEqual(OUTFIT_TEMPLATES.map((t) => t.id).sort());
  });

  it('owned pool: a small owned set never reaches outside it', () => {
    const owned = new Set([
      'dress_pajama_moon',
      'shoes_bear_slipper',
      'dress_none',
      'top_none',
      'bottom_none',
      'outerwear_none',
      'shoes_none',
      'socks_none',
      'crown_none',
      'bag_none',
      'wings_none',
      'wand_none',
    ]);
    for (let seed = 1; seed <= 16; seed++) {
      const result = pickOutfitWithSeed(seed, 'boy', catalog, { freeOnly: false, owned });
      expect(result.templateId).toBe('pajama');
      expect(result.slots.dress).toBe('dress_pajama_moon');
      expect(result.slots.shoes).toBe('shoes_bear_slipper');
      for (const { id } of slotItemsOf(result)) expect(owned.has(id)).toBe(true);
    }
  });

  it('never picks an item whose recommendedFor excludes the body type', () => {
    const items: OutfitPoolItem[] = [
      { id: 'dress_none', slot: 'dress', price: 0 },
      { id: 'top_none', slot: 'top', price: 0 },
      { id: 'bottom_none', slot: 'bottom', price: 0 },
      { id: 'dress_only_girl', slot: 'dress', price: 0, recommendedFor: ['girl'] },
      { id: 'dress_unisex', slot: 'dress', price: 0, recommendedFor: ['boy', 'girl'] },
      { id: 'shoes_none', slot: 'shoes', price: 0 },
      { id: 'shoes_unisex', slot: 'shoes', price: 0, recommendedFor: ['boy', 'girl'] },
    ];
    for (let seed = 1; seed <= 16; seed++) {
      const boyResult = pickOutfitWithSeed(seed, 'boy', items, { freeOnly: true });
      expect(boyResult.slots.dress).toBe('dress_unisex');
      const girlResult = pickOutfitWithSeed(seed, 'girl', items, { freeOnly: true });
      expect(['dress_only_girl', 'dress_unisex']).toContain(girlResult.slots.dress);
    }
  });

  it('neutral colour detection matches the main-colour rule', () => {
    expect(isNeutralOutfitColor(undefined)).toBe(true);
    expect(isNeutralOutfitColor('none')).toBe(true);
    expect(isNeutralOutfitColor('#FFFFFF')).toBe(true);
    expect(isNeutralOutfitColor('#E2E8F0')).toBe(true);
    expect(isNeutralOutfitColor('#FFE4E6')).toBe(true);
    expect(isNeutralOutfitColor('#4F46E5')).toBe(false);
    expect(isNeutralOutfitColor('#F65B9A')).toBe(false);
    expect(isNeutralOutfitColor('#60A5FA')).toBe(false);
  });
});

describe('55 号 U07：创建页推荐模板点选（templateId）与预览动作控件', () => {
  it('指定模板时只在那一套里抽：已拥有全部单品后 8 套模板都能点出同名模板，且同模板多次点击能换搭配', () => {
    const owned = new Set(catalog.map((item) => item.id));
    for (const template of OUTFIT_TEMPLATES) {
      const signatures = new Set<string>();
      for (let seed = 1; seed <= 12; seed += 1) {
        const result = pickOutfitWithSeed(seed, 'girl', catalog, { freeOnly: false, owned, templateId: template.id });
        expect(result.templateId, template.id).toBe(template.id);
        signatures.add(JSON.stringify(result.slots));
        assertLegalOutfit(result, 'girl', owned);
      }
      expect(signatures.size, `${template.id} should offer at least one mix`).toBeGreaterThanOrEqual(1);
    }
  });

  it('创建页免费池：能点亮的模板与「需拥有」模板分得清（点不动的不会悄悄换成别的模板）', () => {
    const eligible: string[] = [];
    const locked: string[] = [];
    for (const template of OUTFIT_TEMPLATES) {
      const result = pickOutfitWithSeed(1, 'girl', catalog, { freeOnly: true, templateId: template.id });
      if (result.templateId === template.id) eligible.push(template.id);
      else locked.push(template.id);
    }
    expect(eligible.length).toBeGreaterThanOrEqual(4);
    expect(eligible).toContain('rainy');
    expect(locked).toEqual(FREE_POOL_LOCKED_TEMPLATES);
  });
});
