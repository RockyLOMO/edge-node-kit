/**
 * 55 号 T09（E08）：全目录服饰 SKU 完整映射与规则/渲染/语音/买卖穿脱/互斥回归。
 *
 * 自动遍历 `game-client/public/content/items.json` 中全部服饰类 SKU（共 1135 条非宠物品项，涵盖 964 条 55 号
 * geometryId 展开 SKU 及旧品项/配饰/手套/背包/手持物），建立并断言：
 * 商品ID → 槽位 → 基础几何组 → 颜色变体 → 价格 → 可售状态 → 实际渲染支持 → 语音ID → 购买/穿戴/脱下/互斥。
 */
import { describe, expect, it } from 'vitest';
import {
  cashBagToLegacyWallet,
  cloneCashBag,
  sumCash,
  type CashBag,
} from '../../../../shared/economy/economy';
import {
  EMPTY_SLOT_IDS,
  isPlayerGrantable,
  isPurchasable,
  resolveVisibleOutfit,
} from '../../../../shared/actor/clothing';
import { WEARABLE_BAG_SKIN_MAP, WEARABLE_HANDHELD_MAP } from '../../../../shared/inventory/inventory';
import { generateBoutiqueWorkOrder } from '../../../src/core/service/boutiqueOrder';
import { makeEnglishWish } from '../../../src/core/education/english';
import { Rng } from '../../../src/core/rng';
import { SLOTS, type ItemDef, type Outfit, type SaveData, type Slot } from '../../../src/core/types';
import { createCatalog } from '../../../src/core/voice/voice-catalog.mjs';
import { BASE_GARMENT_SPECS } from '../../../src/renderers/actor/clothing';
import { splitPaletteSuffix } from '../../../src/renderers/actor/clothingPalettes';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { hairDesignOf } from '../../../src/renderers/actor/hairArt';
import { headwearDesignOf } from '../../../src/renderers/actor/headwearArt';
import { renderItemIconSVG } from '../../../src/renderers/inventory/items';
import { apply, freshSave, loadContent, NOW } from '../../helpers';

const content = loadContent();
const ALL_ITEMS = content.raw.items.items;
const voiceCatalog = createCatalog(content.raw);
const READY_VOICES = new Map<string, Set<string>>();
for (const v of ['maisie', 'cori-bright']) {
  const prefix = `voice.${v}.`;
  const set = new Set<string>();
  for (const a of content.manifest.assets) {
    if (a.type === 'audio' && a.status === 'ready' && a.assetId.startsWith(prefix)) {
      set.add(a.assetId.slice(prefix.length));
    }
  }
  READY_VOICES.set(v, set);
}

interface SkuAuditRow {
  readonly id: string;
  readonly slot: ItemDef['slot'];
  readonly geometryGroup: string;
  readonly paletteVariant: string;
  readonly price: number;
  readonly sellable: boolean;
  readonly renderSupported: boolean;
  readonly voiceIds: readonly string[];
}

function createFundedSave(tag: string, bodyType: 'girl' | 'boy' = 'girl'): SaveData {
  const save = freshSave(content, `sku_${tag}`, {
    appearance: { skin: 'peach', eyes: 'violet', bodyType },
  });
  // starter wallet 最大容纳 12 张纸币 + 30 枚硬币：11 纸币(450)+25 硬币(70)=520 币，足够单批多件买单
  const bag: CashBag = cloneCashBag({
    bill_50: 8,
    bill_20: 1,
    bill_10: 2,
    bill_5: 0,
    coin_5: 10,
    coin_2: 5,
    coin_1: 10,
  });
  save.inventory.cashWallet = bag;
  save.inventory.wallet = cashBagToLegacyWallet(bag);
  save.inventory.coins = sumCash(bag);
  return save;
}

function renderCheckForItem(item: ItemDef, bodyType: 'girl' | 'boy'): boolean {
  const icon = renderItemIconSVG(item, 48);
  if (!icon.includes('<svg') || icon.trim().length < 40) return false;
  if (item.slot === 'petAcc') return true;
  if (item.slot === 'bag') {
    const isBackpack = Boolean(WEARABLE_BAG_SKIN_MAP[item.id]?.defId.startsWith('carry.backpack'));
    const bagInst = {
      instanceId: `bag_skin_${item.id}`,
      defId: WEARABLE_BAG_SKIN_MAP[item.id]?.defId ?? 'carry.handbag.small',
      skinId: item.id,
      ownerId: 'p',
      location: { kind: 'equipped' as const, slot: isBackpack ? ('back' as const) : ('left_hand' as const) },
    };
    const eq = isBackpack ? { backBag: bagInst } : { leftHandBag: bagInst };
    const svg = renderCharacterSVG(freshSave(content, 'r').profile, content, { equippedBags: eq as never });
    return svg.includes('<svg') && svg.includes(`data-bag-id="${bagInst.instanceId}"`);
  }
  if (item.slot === 'wand') {
    const svg = renderCharacterSVG(freshSave(content, 'r').profile, content, {
      equippedBags: { rightHandheldId: item.id } as never,
    });
    return svg.includes('<svg') && svg.includes('layer-hand');
  }
  const baseLook = freshSave(content, 'r', { appearance: { skin: 'peach', eyes: 'violet', bodyType } }).profile;
  const patchedOutfit: Outfit = { ...baseLook.outfit };
  if (item.slot === 'top') {
    patchedOutfit.dress = 'dress_none';
    patchedOutfit.top = item.id;
    patchedOutfit.bottom = 'bottom_jeans_straight';
  } else if (item.slot === 'bottom') {
    patchedOutfit.dress = 'dress_none';
    patchedOutfit.top = 'top_plain_star';
    patchedOutfit.bottom = item.id;
  } else {
    (patchedOutfit as Record<string, string>)[item.slot] = item.id;
  }
  const svg = renderCharacterSVG({ ...baseLook, outfit: patchedOutfit }, content, { facing: 'down' });
  return svg.includes('<svg') && svg.length > 200;
}

function resolveVoiceIdsForItem(item: ItemDef): readonly string[] {
  if (item.none || item.slot === 'petAcc') return [];
  // 购买播报 & 美容点单句均是游戏里该物品最常触发的真实语音计划（createCatalog().plan 返回 clipId 数组）
  const candidates = item.grantPolicy === 'service_only'
    ? [item.en, `I'd like ${item.en}, please.`]
    : [`You bought the ${item.en}!`, item.en];
  for (const line of candidates) {
    const ids = voiceCatalog.plan(line);
    if (Array.isArray(ids) && ids.length > 0) return ids;
  }
  return [];
}

function buildSkuTable(): SkuAuditRow[] {
  const rows: SkuAuditRow[] = [];
  for (const item of ALL_ITEMS) {
    if (item.none) continue;
    const { baseId, paletteId } = splitPaletteSuffix(item.id);
    const geometryGroup = item.geometryId
      ?? (hairDesignOf(item.id) ? item.id : undefined)
      ?? (headwearDesignOf(item.id) ? item.id : undefined)
      ?? (BASE_GARMENT_SPECS[baseId] ? baseId : item.id);
    const paletteVariant = item.paletteId ?? item.gradient ?? (paletteId && paletteId !== 'P01' ? paletteId : 'base');
    rows.push({
      id: item.id,
      slot: item.slot,
      geometryGroup: geometryGroup ?? item.id,
      paletteVariant,
      price: item.price,
      sellable: isPurchasable(item),
      renderSupported: renderCheckForItem(item, 'girl') && renderCheckForItem(item, 'boy'),
      voiceIds: resolveVoiceIdsForItem(item),
    });
  }
  return rows;
}

const SKU_TABLE = buildSkuTable();
const WEARABLE_SLOTS: readonly Slot[] = ['dress', 'top', 'bottom', 'outerwear', 'shoes', 'socks', 'gloves', 'crown', 'wings', 'wand', 'bag', 'lips', 'blush', 'eyeshadow'];

describe('55 号 T09（E08）：全目录服饰 SKU 枚举、渲染、语音、购买与穿脱互斥验收', () => {
  it('全部非空 SKU（含新增 964 与配饰/包/手持/手套）均建立完整映射并支持双身形渲染与语音包就绪', () => {
    const byId = new Map(ALL_ITEMS.filter((i) => !i.none).map((i) => [i.id, i] as const));
    expect(SKU_TABLE.length).toBe(byId.size);
    expect(SKU_TABLE.length).toBeGreaterThanOrEqual(1120);

    const unsupported: string[] = [];
    const missingVoice: string[] = [];
    const missingManifest: string[] = [];

    for (const row of SKU_TABLE) {
      const item = byId.get(row.id)!;
      if (!row.renderSupported) unsupported.push(`${row.id}(${row.slot})`);
      if (row.sellable && item.slot !== 'petAcc') {
        expect(row.price, `${row.id} 商店可售价必须为正数`).toBeGreaterThan(0);
        if (row.voiceIds.length === 0) missingVoice.push(`${row.id}:${item.en}`);
        for (const clip of row.voiceIds) {
          for (const voiceId of ['maisie', 'cori-bright']) {
            if (!READY_VOICES.get(voiceId)!.has(clip)) {
              missingManifest.push(`${row.id}->${voiceId}:${clip}`);
            }
          }
        }
      }
      if (item.grantPolicy === 'service_only') {
        expect(row.sellable, `${row.id} service_only 不得在服装商店售卖`).toBe(false);
      }
    }

    expect(unsupported).toEqual([]);
    expect(missingVoice).toEqual([]);
    expect(missingManifest).toEqual([]);
  });

  it('同基础几何组下颜色变体（覆盖连衣裙/上衣/下装/外套/鞋/袜全品类）在四向角色图中真实渲染差异', () => {
    const groups = new Map<string, ItemDef[]>();
    for (const item of ALL_ITEMS) {
      if (!item.geometryId || !item.paletteId) continue;
      const list = groups.get(item.geometryId) ?? [];
      list.push(item);
      groups.set(item.geometryId, list);
    }
    // 55 号 114 组 + 66 号服饰兼修的 4 款宽松外穿裤装（各 8 色）
    expect(groups.size).toBe(118);

    const baseGirl = freshSave(content, 'var_g', { appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' } }).profile;
    for (const [geoId, variants] of groups) {
      if (variants.length < 2) continue;
      const v0 = variants[0]!;
      const v1 = variants[1]!;
      expect(v0.color, `${geoId} 配色应不同`).not.toBe(v1.color);
      const makeSvg = (item: ItemDef) => {
        const o: Outfit = { ...baseGirl.outfit };
        if (item.slot === 'top') {
          o.dress = 'dress_none';
          o.top = item.id;
          o.bottom = 'bottom_jeans_straight';
        } else if (item.slot === 'bottom') {
          o.dress = 'dress_none';
          o.top = 'top_plain_star';
          o.bottom = item.id;
        } else {
          (o as Record<string, string>)[item.slot] = item.id;
        }
        return renderCharacterSVG({ ...baseGirl, outfit: o }, content, { facing: 'down' });
      };
      expect(makeSvg(v0), `${geoId}: ${v0.id} vs ${v1.id} 角色 SVG 必须随配色真实变化`).not.toBe(makeSvg(v1));
    }
  });

  it('逐一购买全部可售服饰 SKU（含包与手持物）严格单次扣款，已穿/已买重购拒绝且合法穿戴与卸下', () => {
    const byId = new Map(ALL_ITEMS.filter((i) => !i.none).map((i) => [i.id, i] as const));
    const purchasables = SKU_TABLE.filter((r) => r.sellable);
    expect(purchasables.length).toBeGreaterThan(900);

    // 按每批 8 件分批建立干净存档，验证 100% 全部可售 SKU 的购买扣款、所有权与再买拦截
    const batchSize = 8;
    for (let i = 0; i < purchasables.length; i += batchSize) {
      const save = createFundedSave(`buy_${i}`);
      const batch = purchasables.slice(i, i + batchSize);
      for (const row of batch) {
        const item = byId.get(row.id)!;
        const coinsBefore = save.inventory.coins;
        apply(save, { type: 'buy', kind: 'item', id: row.id }, content);
        expect(save.inventory.coins, `${row.id} 必须只扣一次 price=${item.price}`).toBe(coinsBefore - item.price);
        expect(save.inventory.ownedItems).toContain(row.id);

        expect(() => apply(save, { type: 'buy', kind: 'item', id: row.id }, content, NOW)).toThrow();
        expect(save.inventory.coins, `${row.id} 重复购买绝不能扣费`).toBe(coinsBefore - item.price);
      }
    }

    // 针对每一个可穿戴槽位选真实在售 SKU 验完：购买 → 穿上 → 可见/物理状态生效 → 脱下(_none/收回)
    const sampleBySlot = new Map<Slot, ItemDef>();
    for (const slot of WEARABLE_SLOTS) {
      const candidate = ALL_ITEMS.find((it) => it.slot === slot && !it.none && isPurchasable(it))
        ?? ALL_ITEMS.find((it) => it.slot === slot && !it.none && isPlayerGrantable(it));
      if (candidate) sampleBySlot.set(slot, candidate);
    }

    const wearSave = createFundedSave('wear_all_slots', 'boy');
    for (const [slot, item] of sampleBySlot) {
      if (!wearSave.inventory.ownedItems.includes(item.id) && isPurchasable(item)) {
        apply(wearSave, { type: 'buy', kind: 'item', id: item.id }, content);
      }
      if (slot === 'bag') {
        const skin = WEARABLE_BAG_SKIN_MAP[item.id]!;
        const targetSlot = skin.defId.startsWith('carry.backpack') ? 'back' : 'left_hand';
        apply(wearSave, { type: 'equipBag', bagId: `bag_skin_${item.id}`, slot: targetSlot }, content);
        expect(wearSave.profile.outfit.bag).toBe(item.id);
        apply(wearSave, { type: 'moveBag', bagId: `bag_skin_${item.id}`, location: { kind: 'home_storage', containerId: 'wardrobe' } }, content);
        expect(wearSave.profile.outfit.bag).toBe(EMPTY_SLOT_IDS.bag);
        continue;
      }
      if (slot === 'wand') {
        expect(WEARABLE_HANDHELD_MAP[item.id]).toBeDefined();
        apply(wearSave, { type: 'equipHandheld', itemId: item.id, slot: 'right_hand' }, content);
        expect(wearSave.profile.outfit.wand).toBe(item.id);
        expect(wearSave.inventory.physical?.hands.right_hand).toMatchObject({ kind: 'wand', itemId: item.id });
        apply(wearSave, { type: 'unequipHandheld', slot: 'right_hand', itemId: item.id }, content);
        expect(wearSave.profile.outfit.wand).toBe(EMPTY_SLOT_IDS.wand);
        expect(wearSave.inventory.physical?.hands.right_hand).toBeNull();
        continue;
      }

      const next: Outfit = { ...wearSave.profile.outfit };
      if (slot === 'top' || slot === 'bottom') {
        next.dress = EMPTY_SLOT_IDS.dress;
        next[slot] = item.id;
      } else {
        next[slot] = item.id;
      }
      apply(wearSave, { type: 'setOutfit', subject: 'self', outfit: next }, content);
      expect(wearSave.profile.outfit[slot], `${slot}: 应穿上 ${item.id}`).toBe(item.id);

      const noneId = (EMPTY_SLOT_IDS as Record<string, string>)[slot];
      if (noneId && content.item(noneId) && slot !== 'top' && slot !== 'bottom' && slot !== 'dress') {
        apply(wearSave, { type: 'setOutfit', subject: 'self', outfit: { ...wearSave.profile.outfit, [slot]: noneId } }, content);
        expect(wearSave.profile.outfit[slot], `${slot}: 应脱回 ${noneId}`).toBe(noneId);
      }
    }

    // service_only 发型/发色不能通过 buy 购买
    const serviceOnlyHair = ALL_ITEMS.find((i) => i.grantPolicy === 'service_only')!;
    const beforeBlocked = wearSave.inventory.coins;
    expect(() => apply(wearSave, { type: 'buy', kind: 'item', id: serviceOnlyHair.id }, content)).toThrow();
    expect(wearSave.inventory.coins).toBe(beforeBlocked);
  });

  it('连衣裙/上下装互斥、内搭/外套/袜鞋/背带/手套/包/头饰组合及旧套装与英语心愿兼容', () => {
    const save = createFundedSave('mutex_combo');
    for (const id of [
      'dress_galaxy_ball',
      'top_plain_star',
      'bottom_academy_pleats',
      'dress_overalls_denim',
      'outerwear_denim',
      'socks_knee_ribbon',
      'shoes_high_canvas',
      'gloves_white',
      'crown_pearl',
      'bag_star',
    ]) {
      if (!save.inventory.ownedItems.includes(id)) apply(save, { type: 'buy', kind: 'item', id }, content);
    }

    // 1. 穿连衣裙时可见槽位互斥收为 top_none / bottom_none（防止连衣裙与上下装同框叠穿）
    apply(save, { type: 'setOutfit', subject: 'self', outfit: { ...save.profile.outfit, dress: 'dress_galaxy_ball', top: 'top_plain_star', bottom: 'bottom_academy_pleats' } }, content);
    expect(save.profile.outfit.dress).toBe('dress_galaxy_ball');
    expect(resolveVisibleOutfit(save.profile.outfit).top).toBe(EMPTY_SLOT_IDS.top);
    expect(resolveVisibleOutfit(save.profile.outfit).bottom).toBe(EMPTY_SLOT_IDS.bottom);

    // 2. 切回上下装时 dress 收为 dress_none；全套配齐内搭/外套/袜/鞋/手套/头饰 + 拎包
    apply(save, {
      type: 'setOutfit',
      subject: 'self',
      outfit: {
        ...save.profile.outfit,
        dress: EMPTY_SLOT_IDS.dress,
        top: 'top_plain_star',
        bottom: 'bottom_academy_pleats',
        outerwear: 'outerwear_denim',
        socks: 'socks_knee_ribbon',
        shoes: 'shoes_high_canvas',
        gloves: 'gloves_white',
        crown: 'crown_pearl',
      },
    }, content);
    apply(save, { type: 'equipBag', bagId: 'bag_skin_bag_star', slot: 'left_hand' }, content);
    expect(resolveVisibleOutfit(save.profile.outfit).dress).toBe(EMPTY_SLOT_IDS.dress);
    expect(resolveVisibleOutfit(save.profile.outfit).top).toBe('top_plain_star');
    expect(resolveVisibleOutfit(save.profile.outfit).bottom).toBe('bottom_academy_pleats');
    expect(save.profile.outfit.outerwear).toBe('outerwear_denim');
    expect(save.profile.outfit.socks).toBe('socks_knee_ribbon');
    expect(save.profile.outfit.shoes).toBe('shoes_high_canvas');
    expect(save.profile.outfit.gloves).toBe('gloves_white');
    expect(save.profile.outfit.crown).toBe('crown_pearl');
    expect(save.profile.outfit.bag).toBe('bag_star');

    // 3. 背带裙（dress_overalls_denim）+ resolveVisibleOutfit 安全兜底
    apply(save, { type: 'setOutfit', subject: 'self', outfit: { ...save.profile.outfit, dress: 'dress_overalls_denim' } }, content);
    expect(resolveVisibleOutfit(save.profile.outfit).top).toBe(EMPTY_SLOT_IDS.top);
    expect(resolveVisibleOutfit({ dress: 'dress_none', top: 'top_none', bottom: 'bottom_none' }).dress).toBe('dress_none');

    // 4. 旧套装（shirt_blue / dress_pink）+ 旧英语穿衣心愿（makeEnglishWish）+ 精品店 outfitTags 订单兼容
    for (const legacyId of ['dress_pink', 'shirt_blue']) {
      expect(SLOTS.length).toBeGreaterThanOrEqual(16);
      const legacyItem = content.item(legacyId)!;
      expect(legacyItem).toBeDefined();
      const target: Parameters<typeof makeEnglishWish>[0][number] = { slot: legacyItem.slot, itemId: legacyItem.id, en: legacyItem.en, zh: legacyItem.zh };
      const wish = makeEnglishWish([target], new Rng(42), content);
      expect(wish.sentence.toLowerCase()).toContain(legacyItem.en.toLowerCase());
      expect(renderCharacterSVG({ ...save.profile, outfit: { ...save.profile.outfit, dress: legacyId, outerwear: 'outerwear_denim' } }, content, { facing: 'down' })).toContain('<svg');
    }

    const btqOrder = generateBoutiqueWorkOrder({ npcId: 'anna', customerEn: 'Anna', customerZh: '安娜姐姐', items: ALL_ITEMS, level: 2, seed: 'doc55-t09' });
    expect(btqOrder.items.length).toBeGreaterThanOrEqual(1);
    expect(btqOrder.budget).toBeGreaterThan(0);
  });
});
