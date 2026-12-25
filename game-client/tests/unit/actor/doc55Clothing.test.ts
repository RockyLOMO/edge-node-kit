import { normalizeLook } from '../../../src/core/save/default';
import { describe, expect, it } from 'vitest';
import {
  CLOTHING_SLOTS,
  EMPTY_SLOT_IDS,
  OPTIONAL_CLOTHING_SLOTS,
  applyClothingSelection,
  isFreeToUse,
  isPlayerGrantable,
  isPurchasable,
  mergeClothingGroup,
  resolveVisibleOutfit,
  shouldHideInnerSleeves,
  shouldTuckInBoot,
} from '../../../../shared/actor/clothing';
import {
  MAX_OWNED_ITEMS,
  SAVE_FORMAT,
  SAVE_FORMAT_VERSION,
  SAVE_OPTIONAL_SLOTS,
  SAVE_SCHEMA_VERSION,
  SAVE_SLOTS,
  validateSaveBundle,
} from '../../../../shared/save/save-schema';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { HAIR_DESIGNS } from '../../../src/renderers/actor/hairArt';
import { SLOTS } from '../../../src/core/types';
import { applyAction } from '../../../src/core/rules';
import type { Action, RuleContext } from '../../../src/core/types';
import { NOW, freshSave, loadContent } from '../../helpers';

function makeMinimalProfileBundle(overrides?: {
  schemaVersion?: number;
  ownedItems?: string[];
  outfit?: Record<string, string>;
}) {
  const id = 'char_test_55';
  return {
    profile: {
      characterId: id,
      nickname: '小莓',
      appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' },
      outfit: overrides?.outfit ?? { ...DEFAULT_OUTFIT },
      themeId: 'strawberry',
      createdAt: 1000,
      updatedAt: 2000,
      lastScene: 'home',
      tutorialDone: true,
      revision: 1,
      schemaVersion: overrides?.schemaVersion ?? SAVE_SCHEMA_VERSION,
    },
    progress: {
      characterId: id,
      unlocks: [],
      storyFlags: {},
      milestones: [],
      claimedEventIds: [],
      stickers: [],
      discovered: [],
      visited: {},
      wishCursor: 0,
      metrics: {},
      compat: { unknownItemIds: [] },
    },
    inventory: {
      characterId: id,
      coins: 100,
      stars: 10,
      ownedItems: overrides?.ownedItems ?? ['dress_pink', 'dress_blue', 'shoes_pink', 'shoes_white'],
      ownedThemes: ['strawberry'],
      furniture: [],
      recipes: [],
      presets: [],
      customRecipes: [],
    },
    rooms: [
      {
        roomId: `${id}:home`,
        characterId: id,
        themeId: 'strawberry',
        furniture: [],
        ambience: { time: 'day', weather: 'sunny' },
        petSpot: { kind: 'floor', x: 0.5, y: 0.86 },
        layouts: [],
      },
    ],
    pet: {
      characterId: id,
      kind: 'cat',
      name: '咪咪',
      accessory: 'petacc_none',
      affinity: 0,
      mood: 80,
      firstActions: [],
      unlockedActions: ['feed'],
      favoriteFound: false,
      sleeping: false,
    },
    npcs: {
      characterId: id,
      outfits: {},
      friendship: {},
      flags: {},
    },
    quests: [],
    album: [],
    learning: {
      characterId: id,
      skills: {},
      levels: {},
      streaks: {},
      recent: [],
    },
    settings: {
      characterId: id,
      sound: true,
      bgm: true,
      motion: true,
      voice: true,
      restMinutes: 15,
      curriculum: 'both',
      subjectRatio: 'even',
      parentPin: '',
    },
  };
}

describe('Plan 55 Phase B: 16-slot clothing contract & save schema', () => {
  it('locks 16 slots identically across shared/clothing, save-schema, types, and DEFAULT_OUTFIT', () => {
    expect(CLOTHING_SLOTS).toHaveLength(16);
    expect(SAVE_SLOTS).toEqual(CLOTHING_SLOTS);
    expect(SLOTS).toEqual(CLOTHING_SLOTS);
    expect(CLOTHING_SLOTS).toContain('top');
    expect(CLOTHING_SLOTS).toContain('bottom');
    expect(CLOTHING_SLOTS).toContain('outerwear');

    expect(SAVE_OPTIONAL_SLOTS).toEqual(OPTIONAL_CLOTHING_SLOTS);
    expect(OPTIONAL_CLOTHING_SLOTS).toEqual(expect.arrayContaining(['socks', 'gloves', 'top', 'bottom', 'outerwear']));

    for (const slot of CLOTHING_SLOTS) {
      expect(typeof DEFAULT_OUTFIT[slot]).toBe('string');
      expect(DEFAULT_OUTFIT[slot].length).toBeGreaterThan(0);
    }
    expect(SAVE_SCHEMA_VERSION).toBe(2);
    expect(MAX_OWNED_ITEMS).toBe(2048);
  });

  it('enforces dress vs top/bottom mutual exclusion without bare exposure', () => {
    const withDress = resolveVisibleOutfit({
      dress: 'dress_pink',
      top: 'top_tee_white',
      bottom: 'bottom_jeans_blue',
      outerwear: 'outerwear_cardigan_cream',
    });
    expect(withDress.dress).toBe('dress_pink');
    expect(withDress.top).toBe(EMPTY_SLOT_IDS.top);
    expect(withDress.bottom).toBe(EMPTY_SLOT_IDS.bottom);
    expect(withDress.outerwear).toBe('outerwear_cardigan_cream');

    const withSeparates = resolveVisibleOutfit({
      dress: EMPTY_SLOT_IDS.dress,
      top: 'top_tee_white',
      bottom: 'bottom_jeans_blue',
      outerwear: EMPTY_SLOT_IDS.outerwear,
    });
    expect(withSeparates.dress).toBe(EMPTY_SLOT_IDS.dress);
    expect(withSeparates.top).toBe('top_tee_white');
    expect(withSeparates.bottom).toBe('bottom_jeans_blue');

    // Never bare when all three are empty
    const allEmpty = resolveVisibleOutfit({
      dress: EMPTY_SLOT_IDS.dress,
      top: EMPTY_SLOT_IDS.top,
      bottom: EMPTY_SLOT_IDS.bottom,
    });
    expect(allEmpty.dress).toBe(EMPTY_SLOT_IDS.dress);

    // Partial separates fill the missing half safely
    const onlyTop = resolveVisibleOutfit({
      dress: EMPTY_SLOT_IDS.dress,
      top: 'top_tee_white',
      bottom: EMPTY_SLOT_IDS.bottom,
    });
    expect(onlyTop.top).toBe('top_tee_white');
    expect(onlyTop.bottom).toBe(EMPTY_SLOT_IDS.bottom);

    // applyClothingSelection preserves hidden top/bottom when putting on a dress
    const step1 = applyClothingSelection(DEFAULT_OUTFIT, 'top', 'top_tee_white');
    expect(step1.dress).toBe(EMPTY_SLOT_IDS.dress);
    expect(step1.top).toBe('top_tee_white');
    const step2 = applyClothingSelection(step1, 'bottom', 'bottom_jeans_blue');
    const step3 = applyClothingSelection(step2, 'dress', 'dress_blue');
    expect(step3.dress).toBe('dress_blue');
    expect(step3.top).toBe('top_tee_white');
    expect(step3.bottom).toBe('bottom_jeans_blue');
    const step4 = applyClothingSelection(step3, 'dress', EMPTY_SLOT_IDS.dress);
    expect(resolveVisibleOutfit(step4).top).toBe('top_tee_white');
    expect(resolveVisibleOutfit(step4).bottom).toBe('bottom_jeans_blue');
  });

  it('implements anti-clipping rules: outerwear hides inner sleeves and wide_leg tuckInBoot=false', () => {
    expect(shouldHideInnerSleeves(null)).toBe(false);
    expect(shouldHideInnerSleeves({ id: EMPTY_SLOT_IDS.outerwear, none: true })).toBe(false);
    expect(shouldHideInnerSleeves({ id: 'outerwear_coat_camel', slot: 'outerwear', garmentKind: 'outerwear' })).toBe(true);
    expect(shouldHideInnerSleeves({ id: 'outerwear_vest_knit', slot: 'outerwear', coverage: { sleeveLength: 'none' } })).toBe(false);
    expect(shouldHideInnerSleeves({ id: 'outerwear_bolero', slot: 'outerwear', coverage: { hidesInnerSleeves: false } })).toBe(false);

    expect(shouldTuckInBoot({ id: 'bottom_joggers', tuckInBoot: true })).toBe(true);
    expect(shouldTuckInBoot({ id: 'bottom_leggings', variant: 'leggings' })).toBe(true);
    expect(shouldTuckInBoot({ id: 'bottom_wide_leg', tuckInBoot: false })).toBe(false);
    expect(shouldTuckInBoot({ id: 'bottom_wide_leg_denim', variant: 'wide_leg' })).toBe(false);
    expect(shouldTuckInBoot({ id: 'bottom_palazzo', geometryId: 'geo_bottom_wide_leg' })).toBe(false);
  });

  it('normalizes catalog outfits idempotently without inventing separate shirt and shorts ids', () => {
    const content = loadContent();
    for (const [bodyType, dress] of [['girl', 'dress_pink'], ['boy', 'shirt_blue'], ['boy', EMPTY_SLOT_IDS.dress]] as const) {
      const profile = freshSave(content).profile;
      const first = normalizeLook({ appearance: { ...profile.appearance, bodyType }, outfit: { ...profile.outfit, dress } }, content);
      expect(first.unknownIds).toEqual([]);
      expect(first.look.appearance.bodyType).toBe(bodyType);
      expect(first.look.outfit).toMatchObject({ dress, top: EMPTY_SLOT_IDS.top, bottom: EMPTY_SLOT_IDS.bottom, outerwear: EMPTY_SLOT_IDS.outerwear });
      expect(normalizeLook(first.look, content)).toEqual(first);
    }
  });

  it('merges dress/top/bottom as an atomic clothing group in mergeClothingGroup', () => {
    const base = { dress: 'dress_pink', top: EMPTY_SLOT_IDS.top, bottom: EMPTY_SLOT_IDS.bottom };
    const localSeparates = { dress: EMPTY_SLOT_IDS.dress, top: 'top_tee_white', bottom: 'bottom_jeans_blue' };
    const remoteDress = { dress: 'dress_blue', top: EMPTY_SLOT_IDS.top, bottom: EMPTY_SLOT_IDS.bottom };

    // Only local changed -> local wins
    const onlyLocal = mergeClothingGroup(base, localSeparates, base, () => 'remote');
    expect(onlyLocal.outcome).toBe('local');
    expect(onlyLocal.value).toEqual(localSeparates);

    // Only remote changed -> remote wins
    const onlyRemote = mergeClothingGroup(base, base, remoteDress, () => 'local');
    expect(onlyRemote.outcome).toBe('remote');
    expect(onlyRemote.value).toEqual(remoteDress);

    // Both changed -> atomic conflict resolution, never mixes dress_blue with top_tee_white
    const conflictRemote = mergeClothingGroup(base, localSeparates, remoteDress, () => 'remote');
    expect(conflictRemote.outcome).toBe('conflict');
    expect(conflictRemote.winner).toBe('remote');
    expect(conflictRemote.value).toEqual(remoteDress);

    const conflictLocal = mergeClothingGroup(base, localSeparates, remoteDress, () => 'local');
    expect(conflictLocal.outcome).toBe('conflict');
    expect(conflictLocal.winner).toBe('local');
    expect(conflictLocal.value).toEqual(localSeparates);

  });

  it('supports MAX_OWNED_ITEMS = 2048 and rejects a future schema', () => {
    const items2048 = Array.from({ length: MAX_OWNED_ITEMS }, (_, i) => `item_${i}`);
    const items2049 = [...items2048, 'item_overflow'];

    const okBundle = {
      format: SAVE_FORMAT,
      formatVersion: SAVE_FORMAT_VERSION,
      exportedAt: '2026-12-14T00:00:00Z',
      app: { schemaVersion: SAVE_SCHEMA_VERSION, contentVersion: '1.0.0' },
      profiles: [makeMinimalProfileBundle({ schemaVersion: SAVE_SCHEMA_VERSION, ownedItems: items2048 })],
    };
    expect(validateSaveBundle(okBundle).ok).toBe(true);

    const overflowBundle = {
      ...okBundle,
      profiles: [makeMinimalProfileBundle({ schemaVersion: SAVE_SCHEMA_VERSION, ownedItems: items2049 })],
    };
    expect(validateSaveBundle(overflowBundle).ok).toBe(false);

    const futureBundle = {
      ...okBundle,
      app: { schemaVersion: SAVE_SCHEMA_VERSION + 1, contentVersion: '2.0.0' },
    };
    const futureResult = validateSaveBundle(futureBundle);
    expect(futureResult.ok).toBe(false);
    if (!futureResult.ok) expect(futureResult.tooNew).toBe(true);

  });
});

describe('Plan 55 §8.4-8.5: grant rules and wardrobe capacity are the same offline and on the server', () => {
  const content = loadContent();

  it('isPlayerGrantable / isPurchasable / isFreeToUse: empty slots, service-only slots and NPC-only entries are never given for a price of 0', () => {
    expect(isPlayerGrantable({ none: true, price: 0 })).toBe(false);
    for (const grantPolicy of ['npc_only', 'service_only', 'none'] as const) {
      expect(isPlayerGrantable({ slot: 'dress', price: 10, grantPolicy }), grantPolicy).toBe(false);
    }
    // 判定只看归属策略，不看槽位：美容院服务专属是靠 grantPolicy 表达的
    expect(isPlayerGrantable({ slot: 'hairStyle', price: 14 })).toBe(true);
    expect(isPlayerGrantable({ slot: 'hairStyle', price: 8, grantPolicy: 'service_only' })).toBe(false);
    // 没写策略的旧物品照旧：付费的能买，免费的公开款能直接用
    expect(isPlayerGrantable({ slot: 'wand', price: 0 })).toBe(true);
    expect(isPurchasable({ slot: 'dress', price: 15 })).toBe(true);
    expect(isPurchasable({ slot: 'dress', price: 0 })).toBe(false);
    // 55 号的策略
    expect(isPurchasable({ slot: 'top', price: 10, grantPolicy: 'paid' })).toBe(true);
    expect(isPlayerGrantable({ slot: 'top', price: 10, grantPolicy: 'free_all' })).toBe(true);
    expect(isFreeToUse({ slot: 'top', price: 0, grantPolicy: 'free_all' })).toBe(true);
    // 只在创建时可选的：创建时没选，就不能因为价格 0 白用
    expect(isFreeToUse({ slot: 'top', price: 0, grantPolicy: 'starter_choice' })).toBe(false);
    expect(isFreeToUse({ slot: 'wand', price: 0 })).toBe(true);
    expect(isFreeToUse({ slot: 'wand', price: 10 })).toBe(false);
  });

  it('55 号新发型：创建时的免费款是 0 价，其余只能由美容院服务解锁（价格字段是服务价，不上价签）；原有付费发型照旧能在商店买', () => {
    const hairs = [...content.items.values()].filter((item) => item.slot === 'hairStyle');
    expect(hairs.length).toBeGreaterThanOrEqual(39);
    const plan55 = hairs.filter((item) => HAIR_DESIGNS.some((d) => d.geometryId === item.id));
    expect(plan55).toHaveLength(24);
    for (const design of HAIR_DESIGNS) {
      const item = content.item(design.geometryId)!;
      expect(item.hairStyle, design.geometryId).toBe(design.style);
      if (design.starter) {
        expect(item.price, design.geometryId).toBe(0);
        expect(item.grantPolicy, design.geometryId).toBe('free_all');
        expect(isFreeToUse(item), design.geometryId).toBe(true);
      } else {
        expect(item.price, design.geometryId).toBe(design.servicePrice);
        expect(item.grantPolicy, design.geometryId).toBe('service_only');
        expect(isPurchasable(item), design.geometryId).toBe(false);
        expect(isFreeToUse(item), design.geometryId).toBe(false);
      }
    }
    // 52 号原有的付费发型（侧马尾等）没有写策略，精品店照旧卖
    const legacyPaid = hairs.filter((item) => !HAIR_DESIGNS.some((d) => d.geometryId === item.id) && item.price > 0);
    expect(legacyPaid.length).toBeGreaterThan(0);
    for (const item of legacyPaid) expect(isPurchasable(item), item.id).toBe(true);
  });

  const tryApply = (save: ReturnType<typeof freshSave>, action: Action) => {
    const ctx: RuleContext = { now: NOW, journal: [] };
    try {
      applyAction(save, action, content, ctx);
      return { ok: true, error: null };
    } catch (e) {
      return { ok: false, error: e as { code: string } };
    }
  };

  it('离线买服饰：只能由美容院服务解锁的发型不能买进衣柜；原有的付费发型照旧能买', () => {
    const save = freshSave(content);
    expect(tryApply(save, { type: 'buy', kind: 'item', id: 'hair_textured' })).toEqual({ ok: false, error: expect.objectContaining({ code: 'CANNOT_BUY' }) });
    expect(save.inventory.ownedItems).not.toContain('hair_textured');
    expect(tryApply(save, { type: 'buy', kind: 'item', id: 'hair_side_pony' }).ok).toBe(true);
    expect(save.inventory.ownedItems).toContain('hair_side_pony');
    // 旧规则的报错不变
    expect(tryApply(save, { type: 'buy', kind: 'item', id: 'nope' }).error?.code).toBe('UNKNOWN_ITEM');
    expect(tryApply(save, { type: 'buy', kind: 'item', id: 'dress_pink' }).error?.code).toBe('ALREADY_OWNED');
  });

  it('离线买服饰：衣柜满了在扣钱之前拒绝；刚好剩最后一个位置时能买', () => {
    const save = freshSave(content);
    const price = content.item('dress_purple')!.price;
    const coins = save.inventory.coins;
    while (save.inventory.ownedItems.length < MAX_OWNED_ITEMS) save.inventory.ownedItems.push(`filler_${save.inventory.ownedItems.length}`);
    expect(tryApply(save, { type: 'buy', kind: 'item', id: 'dress_purple' })).toEqual({ ok: false, error: expect.objectContaining({ code: 'WARDROBE_FULL' }) });
    expect(save.inventory.coins, '被拒绝的购买不能扣钱').toBe(coins);
    expect(save.inventory.ownedItems).toHaveLength(MAX_OWNED_ITEMS);
    save.inventory.ownedItems.pop();
    expect(tryApply(save, { type: 'buy', kind: 'item', id: 'dress_purple' }).ok).toBe(true);
    expect(save.inventory.ownedItems).toHaveLength(MAX_OWNED_ITEMS);
    expect(save.inventory.coins).toBe(coins - price);
  });
});
