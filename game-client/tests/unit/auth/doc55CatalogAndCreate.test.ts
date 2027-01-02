import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { HANDHELD_ART, HANDHELD_DESIGNS } from '../../../src/renderers/inventory/bagArt';
import { getGarmentSpec, isDesignGarment } from '../../../src/renderers/actor/clothing';
import { HAIR_DESIGNS } from '../../../src/renderers/actor/hairArt';
import { HEADWEAR_DESIGNS } from '../../../src/renderers/actor/headwearArt';
import { renderItemIconSVG } from '../../../src/renderers/inventory/items';
import { wornKindOf } from '../../../src/renderers/actor/wornIcons';
import { PALM_OFFSET } from '../../../src/renderers/actor/limbs';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { HAIR_STYLES, type ItemDef } from '../../../src/core/types';
import { isWearableHandheldId, WEARABLE_HANDHELD_MAP } from '../../../../shared/inventory/inventory';
import { EMPTY_SLOT_IDS, type ClothingSlot } from '../../../../shared/actor/clothing';
import { loadContent } from '../../helpers';
import {
  PLAN55_PALETTES,
  PLAN55_STARTER_FREE_IDS,
  diffAgainstDisk,
  generatePlan55Catalog,
  mergeIntoCatalog,
} from '../../../scripts/gen-clothing-catalog.mjs';
import { CLOTHING_PALETTES, splitPaletteSuffix, paletteSuffix } from '../../../src/renderers/actor/clothingPalettes';
import {
  PaginatedThumbnailCache, catalogItemId, itemsForWardrobeTab,
  groupCatalogByGeometry,
} from '../../../src/ui/actor/wardrobeCatalogView';
import {
  BOY_DEFAULT_FIELDS,
  GIRL_DEFAULT_FIELDS,
  applyBodyTypeDefaults,
  type CreateDraft,
} from '../../../src/scenes/auth/create';

describe('55 号 Phase D：178 基础款目录生成器', () => {
  const catalog = generatePlan55Catalog();
  const newDesigns = catalog.baseDesigns.filter(d => d.palettes.includes('P13'));
  const newIds = new Set(newDesigns.map(d => d.geometryId));

  it('178 基础设计分组数量严格等于 178', () => {
    expect(catalog.stats.baseDesignCount).toBe(178);
    expect(catalog.baseDesigns).toHaveLength(178);
    expect(catalog.stats.byGroup).toEqual({
      dressAndSkirt: 22,
      topTee: 18,
      topSweater: 8,
      outerwear: 18,
      shorts: 12,
      pants: 14,
      overalls: 4,
      onepiece: 8,
      sportSet: 6,
      shoes: 14,
      socks: 6,
      hair: 24,
      crown: 16,
      handheld: 8,
    });
  });

  it('所有目录项 ID 唯一且为 ≤ 40 字符的 ASCII', () => {
    const allEntries = [
      ...catalog.items,
      ...catalog.hairStyles,
      ...catalog.hairColors,
      ...catalog.handhelds,
    ];
    const seen = new Set<string>();
    for (const entry of allEntries) {
      expect(seen.has(entry.id), `duplicate id: ${entry.id}`).toBe(false);
      seen.add(entry.id);
      expect(entry.id.length, `id too long: ${entry.id}`).toBeLessThanOrEqual(40);
      expect(/^[\x20-\x7E]+$/.test(entry.id), `non-ASCII id: ${entry.id}`).toBe(true);
      expect(entry.geometryId).toBeTruthy();
      expect(entry.slot).toBeTruthy();
      expect(entry.garmentKind).toBeTruthy();
      expect(/^[a-z0-9_]+$/i.test(entry.id), `id charset: ${entry.id}`).toBe(true);
      // free_all = 公开的免费款（价格 0）；paid = 商店出售；service_only = 只能由美容院服务解锁
      expect(['free_all', 'paid', 'service_only']).toContain(entry.grantPolicy);
      expect(entry.assetId).toBe(`item.${entry.id}`);
      expect(entry.en).toBe(entry.en.toLowerCase());
    }
  });

  it('磁盘上的 items.json 就是生成器的输出：不多不少、字段一致；再合并一次不变，旧条目原样保留', () => {
    expect(diffAgainstDisk(catalog)).toEqual([]);
    const disk = JSON.parse(readFileSync(new URL('../../../public/content/items.json', import.meta.url), 'utf8')) as {
      items: Array<{ id: string; en: string }>;
    };
    expect(disk.items).toHaveLength(1422);
    expect(mergeIntoCatalog(disk, catalog).items).toEqual(disk.items);
    // 旧目录（含空槽、shirt_blue、hat_green 和 52 号的付费发型）一条不少，名字没被改写
    const byId = new Map(disk.items.map((item) => [item.id, item]));
    for (const id of ['dress_pink', 'dress_aurora', 'shirt_blue', 'hat_green', 'hair_side_pony', 'handheld_star_lantern', 'dress_none', 'top_none', 'wand_star']) {
      expect(byId.has(id), id).toBe(true);
    }
    expect(byId.get('shirt_blue')!.en).toBe('blue shirt');
    expect(byId.get('hat_green')!.en).toBe('green hat');
    // 178 个基础款 + 4 个渐变发色各有一句自己的英文名（语音片段按名字生成）；同一个基础款的所有配色共用这一句
    const generated = [...catalog.items, ...catalog.hairStyles, ...catalog.hairColors, ...catalog.handhelds];
    expect(new Set(generated.map((item) => item.en)).size).toBe(182);
    for (const design of catalog.baseDesigns) {
      const variants = generated.filter((item) => item.geometryId === design.geometryId);
      expect(new Set(variants.map((item) => item.en)), design.geometryId).toEqual(new Set([design.en.toLowerCase()]));
    }
  });

  it('55 号 §5.15 的价格和免费初始款：只有免费清单里的 P01 是 0 价，其余配色照价目表；颜色就是配色表', () => {
    const price = (id: string): number => catalog.items.find((i) => i.id === id)!.price;
    for (const [id, expected] of [
      ['bottom_plaid_kilt', 12], ['dress_petal_sprite', 18], ['dress_bow_gala', 28], ['dress_crystal_snow', 28], ['dress_midnight_comet', 28],
      ['top_dino_print', 10], ['top_sweater_cable', 14], ['outerwear_puffer', 18], ['bottom_chino_shorts', 10], ['bottom_cargo_pants', 14],
      ['dress_overalls_garden', 18], ['dress_pajama_moon', 20], ['dress_football_set', 18],
      ['shoes_low_skate', 12], ['shoes_low_velcro', 12], ['shoes_high_star', 16], ['shoes_ankle_boot', 16], ['shoes_rainbow_boot', 16],
      ['socks_over_knee_star', 4], ['crown_headband_bow', 8], ['crown_tiara_flower', 12], ['crown_beanie', 12],
    ] as const) {
      expect(price(id), id).toBe(expected);
    }
    const free = catalog.items.filter((i) => i.price === 0 && !newIds.has(i.geometryId));
    expect(free.map((i) => i.id).sort()).toEqual([...PLAN55_STARTER_FREE_IDS].sort());
    for (const item of free) {
      expect(item.grantPolicy, item.id).toBe('free_all');
      expect(item.starterAvailable, item.id).toBe(true);
      expect(item.paletteId, item.id).toBe('P01');
    }
    for (const item of catalog.items) {
      if (item.paletteId !== 'P01' && !newIds.has(item.geometryId)) {
        expect(item.price, item.id).toBeGreaterThan(0);
        expect(item.starterAvailable, item.id).toBeUndefined();
      }
      const p = CLOTHING_PALETTES[item.paletteId as keyof typeof CLOTHING_PALETTES];
      expect([item.color, item.accent, item.shade], item.id).toEqual([p.primary, p.accent, p.shade]);
    }
    // 礼裙才有进阶配色；长裤显式标 tuckInBoot（阔腿裤 false），没有裤腿的衣物不带这个字段
    expect(catalog.items.filter((i) => i.geometryId === 'dress_lace_tea')).toHaveLength(8);
    expect(catalog.items.find((i) => i.id === 'bottom_wide_leg')!.tuckInBoot).toBe(false);
    expect(catalog.items.find((i) => i.id === 'bottom_jeans_straight')!.tuckInBoot).toBe(true);
    expect(catalog.items.find((i) => i.id === 'top_plain_star')!.tuckInBoot).toBeUndefined();
  });

  it('74 号的 24 款 × 9 个真实色号可逆，每款只有指定的代表色免费，其他 SKU 按基础售价', () => {
    const free = ['19','01','14','15','16','15','20','17','17','01','19','19',
      '13','13','18','14','20','17','15','16','13','18','19','15'];
    expect(newDesigns).toHaveLength(24);
    const variants = catalog.items.filter(i => newIds.has(i.geometryId));
    expect(variants).toHaveLength(216);
    expect(variants.filter(i => i.price === 0)).toHaveLength(24);
    expect(variants.filter(i => i.price > 0)).toHaveLength(192);
    for (const [index, design] of newDesigns.entries()) {
      const colors = variants.filter(i => i.geometryId === design.geometryId);
      expect(colors.map(i => i.paletteId)).toEqual(['P01','P13','P14','P15','P16','P17','P18','P19','P20']);
      for (const item of colors) {
        const { baseId, paletteId = 'P01' } = splitPaletteSuffix(item.id);
        expect([baseId, paletteId, baseId + paletteSuffix(paletteId)]).toEqual([design.geometryId, item.paletteId, item.id]);
        const starter = item.paletteId === 'P' + free[index];
        expect(item.price, item.id).toBe(starter ? 0 : design.price);
        expect(item.grantPolicy, item.id).toBe(starter ? 'free_all' : 'paid');
        expect(item.starterAvailable, item.id).toBe(starter ? true : undefined);
      }
    }
    expect(splitPaletteSuffix('top_test_p21').baseId).toBe('top_test_p21');
  });

  it('words 都在词汇表里；鞋袜带着鞋帮高度和袜长；发型按 52 号服务规则登记（免费款 0 价，其余服务专属）', () => {
    const vocabulary = new Set((JSON.parse(readFileSync(new URL('../../../public/content/skills.json', import.meta.url), 'utf8')) as { words: Array<{ id: string }> }).words.map((w) => w.id));
    const all = [...catalog.items, ...catalog.hairStyles, ...catalog.hairColors, ...catalog.handhelds];
    for (const entry of all) for (const word of entry.words) expect(vocabulary.has(word), `${entry.id}: ${word}`).toBe(true);
    for (const item of catalog.items) {
      if (item.slot === 'shoes') expect(['low', 'mid', 'high', 'boot', 'open'], item.id).toContain(item.footwearCut);
      if (item.slot === 'socks') expect(['no_show', 'ankle', 'crew', 'knee', 'over_knee', 'tights'], item.id).toContain(item.sockHeight);
    }
    for (const design of HAIR_DESIGNS) {
      const item = catalog.hairStyles.find((i) => i.id === design.geometryId)!;
      expect(item.hairStyle).toBe(design.style);
      expect(item.grantPolicy).toBe(design.starter ? 'free_all' : 'service_only');
      expect(item.price).toBe(design.starter ? 0 : design.servicePrice);
    }
    expect(catalog.hairColors.map((c) => [c.id, c.price, c.grantPolicy])).toEqual([
      ['hairc_sunset', 12, 'service_only'], ['hairc_ocean', 12, 'service_only'], ['hairc_berry', 12, 'service_only'], ['hairc_aurora', 12, 'service_only'],
    ]);
    expect(catalog.handhelds.every((h) => h.price === 10 && h.grantPolicy === 'paid')).toBe(true);
  });

  it('20 套配色表与 4 个渐变发色完整，四款礼裙生成 P01–P12', () => {
    expect(PLAN55_PALETTES).toHaveLength(20);
    expect(catalog.hairColors.map((c: { id: string }) => c.id)).toEqual([
      'hairc_sunset',
      'hairc_ocean',
      'hairc_berry',
      'hairc_aurora',
    ]);
    const galaxyVariants = catalog.items.filter(
      (i: { geometryId: string }) => i.geometryId === 'dress_galaxy_ball',
    );
    expect(galaxyVariants).toHaveLength(12);
    const teeVariants = catalog.items.filter(
      (i: { geometryId: string }) => i.geometryId === 'top_plain_star',
    );
    expect(teeVariants).toHaveLength(8);
  });

  it('长裤 tuckInBoot 显式标记：宽松款与 wide_leg 外覆靴筒，其余款塞进靴筒', () => {
    const pants = catalog.baseDesigns.filter((d) => d.group === 'pants');
    expect(pants).toHaveLength(14);
    for (const p of pants) {
      if (['bottom_wide_leg', 'bottom_relaxed_chinos', 'bottom_relaxed_cargo_pants'].includes(p.geometryId)) {
        expect(p.tuckInBoot).toBe(false);
      } else {
        expect(p.tuckInBoot).toBe(true);
      }
    }
  });
});

describe('55 号 Phase E：衣柜按 geometryId 折叠与缩略图分页懒渲染', () => {
  const catalog = generatePlan55Catalog();

  it('groupCatalogByGeometry 将展开项折叠为基础款卡片并标注色点拥有状态', () => {
    const owned = new Set(['dress_galaxy_ball', 'dress_galaxy_ball_p09', 'top_plain_star']);
    const cards = groupCatalogByGeometry(catalog.items, owned);
    // 178 - 24(hair) - 8(handheld) = 146 个可配色基础款
    expect(cards).toHaveLength(146);

    const galaxyCard = cards.find((c) => c.geometryId === 'dress_galaxy_ball');
    expect(galaxyCard).toBeDefined();
    expect(galaxyCard!.totalCount).toBe(12);
    expect(galaxyCard!.ownedCount).toBe(2);
    expect(galaxyCard!.swatches[0].paletteId).toBe('P01');
    expect(galaxyCard!.swatches[0].owned).toBe(true);
    expect(galaxyCard!.swatches[1].owned).toBe(false);
    expect(galaxyCard!.swatches.find((s) => s.paletteId === 'P09')?.owned).toBe(true);
  });

  it('74 号试衣、实体衣柜按同一版型选中实际 SKU，未购买的颜色不能穿出门', () => {
    const items = loadContent().raw.items.items.filter(i => i.geometryId === 'top_petal_collar');
    const free = 'top_petal_collar_p19';
    const paid = 'top_petal_collar_p14';
    const wardrobe = itemsForWardrobeTab(items, 'top', new Set([paid]));
    const cards = groupCatalogByGeometry(itemsForWardrobeTab(items, 'top', 'tryon'), []);
    expect(cards).toHaveLength(1);
    const [card] = cards;
    expect(card.swatches).toHaveLength(9);
    expect(card.defaultItemId).toBe(free);
    expect(card.ownedCount).toBe(1);
    expect(catalogItemId(card, null, paid)).toBe(paid);
    expect(catalogItemId(card, free, paid)).toBe(free);
    expect(wardrobe.map(i => i.id).sort()).toEqual([paid, free]);
    const [owned] = groupCatalogByGeometry(wardrobe, [paid]);
    expect(owned.swatches.every(sw => sw.owned)).toBe(true);
    expect(catalogItemId(owned, 'top_petal_collar_p18', free)).toBe(free);
  });

  it('PaginatedThumbnailCache 仅渲染当前可见页并命中缓存', () => {
    const cache = new PaginatedThumbnailCache(64);
    const ids = Array.from({ length: 50 }, (_, i) => `item_${i}`);
    let calls = 0;
    const renderSvg = (id: string) => {
      calls += 1;
      return `<svg data-id="${id}"></svg>`;
    };

    const page0 = cache.renderVisiblePage(ids, 0, 12, renderSvg);
    expect(page0.visibleIds).toHaveLength(12);
    expect(page0.renderedCount).toBe(12);
    expect(calls).toBe(12);
    expect(cache.size).toBe(12);

    // 重复渲染同一页应全部命中缓存
    const page0Again = cache.renderVisiblePage(ids, 0, 12, renderSvg);
    expect(page0Again.renderedCount).toBe(0);
    expect(calls).toBe(12);

    // 翻到下一页只渲染新页的 12 项
    const page1 = cache.renderVisiblePage(ids, 1, 12, renderSvg);
    expect(page1.visibleIds[0]).toBe('item_12');
    expect(page1.renderedCount).toBe(12);
    expect(calls).toBe(24);
  });
});

describe('55 号 Phase E：七步创建草稿迁移与 bodyType 默认值', () => {
  it('applyBodyTypeDefaults 正确应用男孩/女孩默认并保留用户已编辑字段', () => {
    const base: CreateDraft = {
      step: 0,
      stepKey: 'gender',
      bodyType: null,
      ...GIRL_DEFAULT_FIELDS,
      bag: 'bag_none',
      wings: 'wings_none',
      wand: 'wand_none',
      themeId: 'strawberry',
      petKind: 'rabbit',
      petColor: 'white',
      petName: '棉花糖',
    };

    const boyDraft = applyBodyTypeDefaults(base, 'boy');
    expect(boyDraft.bodyType).toBe('boy');
    expect(boyDraft.nickname).toBe(BOY_DEFAULT_FIELDS.nickname);
    expect(boyDraft.top).toBe('top_plain_star');
    expect(boyDraft.bottom).toBe('bottom_denim_shorts');
    expect(boyDraft.dress).toBe('dress_none');

    // 用户已编辑过 nickname 后再切换身形，nickname 保留
    const edited = new Set(['nickname']);
    const switchedGirl = applyBodyTypeDefaults({ ...boyDraft, nickname: '自定义名' }, 'girl', edited);
    expect(switchedGirl.bodyType).toBe('girl');
    expect(switchedGirl.nickname).toBe('自定义名');
    expect(switchedGirl.dress).toBe('dress_pink');
  });
});

describe('55 号 §5.12–5.14：发型 / 头饰 / 手持物款式表都能真的穿戴上', () => {
  const content = loadContent();
  const look = (patch: Partial<Record<string, string>>) =>
    ({ appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' }, outfit: { ...DEFAULT_OUTFIT, ...patch } }) as Parameters<typeof renderCharacterSVG>[0];
  /** 去掉每次渲染都不同的 uid，剩下的差异只来自款式 */
  const normalize = (svg: string): string => svg.replace(/ch_\d+|_\d{6,}/g, '_X');

  it('24 款发型的样式 id 都在 HAIR_STYLES 里，正 / 背 / 侧三向各画出 24 种不同的发型', () => {
    expect(HAIR_DESIGNS).toHaveLength(24);
    expect(HAIR_DESIGNS.filter((d) => d.recommendedFor.includes('boy'))).toHaveLength(12);
    expect(HAIR_DESIGNS.filter((d) => d.recommendedFor.includes('girl'))).toHaveLength(12);
    expect(HAIR_DESIGNS.filter((d) => d.starter)).toHaveLength(12);
    for (const d of HAIR_DESIGNS) expect(HAIR_STYLES, d.geometryId).toContain(d.style);
    for (const facing of ['down', 'right', 'up'] as const) {
      const shapes = new Set(HAIR_DESIGNS.map((d) => normalize(renderCharacterSVG(look({ hairStyle: d.geometryId }), content, { facing, still: true }))));
      expect(shapes.size, `facing ${facing}`).toBe(24);
    }
    // 基础款 15 个发型照旧能画（新旧同一张表）
    expect(normalize(renderCharacterSVG(look({ hairStyle: 'hair_bob' }), content, { facing: 'down', still: true })))
      .not.toBe(normalize(renderCharacterSVG(look({ hairStyle: 'hair_boy_short' }), content, { facing: 'down', still: true })));
  });

  it('16 款头饰按款式表分正 / 背 / 侧出图，每款三向都戴着且互不相同', () => {
    expect(HEADWEAR_DESIGNS).toHaveLength(16);
    for (const facing of ['down', 'right', 'up'] as const) {
      const shapes = new Set<string>();
      for (const d of HEADWEAR_DESIGNS) {
        const svg = renderCharacterSVG(look({ crown: d.geometryId }), content, { facing, still: true });
        expect(svg, `${d.geometryId} ${facing}`).toContain(`data-headwear="${d.geometryId}"`);
        shapes.add(normalize(svg));
      }
      expect(shapes.size, `facing ${facing}`).toBe(16);
    }
  });

  it('8 款手持物都登记在 WEARABLE_HANDHELD_MAP（能进真实左 / 右手槽），英文名和颜色与款式表一致', () => {
    expect(HANDHELD_DESIGNS).toHaveLength(8);
    for (const d of HANDHELD_DESIGNS) {
      expect(isWearableHandheldId(d.geometryId), d.geometryId).toBe(true);
      expect(WEARABLE_HANDHELD_MAP[d.geometryId]?.en, d.geometryId).toBe(d.en);
      expect(WEARABLE_HANDHELD_MAP[d.geometryId]?.color, d.geometryId).toBe(d.color);
      expect(WEARABLE_HANDHELD_MAP[d.geometryId]?.accent, d.geometryId).toBe(d.accent);
      expect(HANDHELD_ART(d.geometryId).length, d.geometryId).toBeGreaterThan(40);
    }
  });

  it('真实装备路径：右手持 8 款手持物时，四向里物品的抓握点都落在右手掌心', () => {
    for (const d of HANDHELD_DESIGNS) {
      for (const facing of ['down', 'right', 'left', 'up'] as const) {
        const svg = renderCharacterSVG(look({ wand: 'wand_none', hairStyle: 'hair_crop', crown: 'crown_none' }), content, { facing, still: true, equippedBags: { rightHandheldId: d.geometryId } });
        const item = /class="layer-equipped-handheld"[^>]*transform="translate\(([-\d.]+) ([-\d.]+)\)/.exec(svg);
        const hand = /class="layer-hand" data-hand="right"[^>]*transform="translate\(([-\d.]+) ([-\d.]+)\) rotate\(([-\d.]+)\)/.exec(svg);
        expect(item, `${d.geometryId} ${facing} 物品`).not.toBeNull();
        expect(hand, `${d.geometryId} ${facing} 右手`).not.toBeNull();
        const wristX = Number(hand![1]);
        const wristY = Number(hand![2]);
        const rad = (Number(hand![3]) * Math.PI) / 180;
        // 掌心离腕 PALM_OFFSET（6），沿手的朝向；腕关节圆的半径 6.5 以内的偏差来自掌心取整
        const gap = Math.hypot(Number(item![1]) - (wristX - Math.sin(rad) * PALM_OFFSET), Number(item![2]) - (wristY + Math.cos(rad) * PALM_OFFSET));
        expect(gap, `${d.geometryId} ${facing} 抓握点到掌心`).toBeLessThan(1.5);
      }
    }
  });
});

describe('55 号 L1：1212 条目录项的颜色、穿在人物身上的画法、图标三者一致', () => {
  const content = loadContent();
  const catalog = generatePlan55Catalog();
  /** 去掉每次渲染都不同的 id，剩下的差异只来自款式和颜色 */
  const stripIds = (svg: string): string =>
    svg.replace(/ch_\d+/g, 'ch_X').replace(/ id="[^"]*"/g, ' id="X"').replace(/url\(#?[^)]*\)/g, 'url(#X)').replace(/href="#[^"]*"/g, 'href="#X"');
  const look = (patch: Partial<Record<string, string>>, bodyType: 'girl' | 'boy' = 'girl') =>
    ({ appearance: { skin: 'peach', eyes: 'violet', bodyType }, outfit: { ...DEFAULT_OUTFIT, ...patch } }) as Parameters<typeof renderCharacterSVG>[0];
  const count = (svg: string, re: RegExp): number => (svg.match(re) ?? []).length;
  /** 磁盘目录里的一条（断言它存在，类型上去掉 undefined） */
  const diskItem = (id: string): ItemDef => {
    const item = content.item(id);
    expect(item, id).toBeDefined();
    return item!;
  };
  /**
   * 只穿这一件：上衣 / 下装要把连衣裙槽清空（连衣裙优先于上下装）；袜子光脚看（船袜穿在鞋里时本来就看不见）。
   */
  const wearing = (slot: string, id: string): Partial<Record<string, string>> => ({
    [slot]: id,
    ...(slot === 'top' || slot === 'bottom' ? { dress: EMPTY_SLOT_IDS.dress } : {}),
    ...(slot === 'socks' ? { shoes: EMPTY_SLOT_IDS.shoes } : {}),
  });
  const idsOf = (design: { geometryId: string; palettes: readonly string[] }): string[] =>
    (design.palettes.length ? design.palettes : ['P01']).map((p) => (p === 'P01' ? design.geometryId : `${design.geometryId}_${p.toLowerCase()}`));

  it('每一条 55 号衣装 / 鞋袜目录项：按 ID 取到的款式和配色就是目录项写着的那一套（首配色不带后缀 = P01，不再按 ID 哈希挑颜色）', () => {
    expect(catalog.items).toHaveLength(1208);
    // 头饰不走衣装描述符（颜色直接取配色表），这里只查衣装和鞋袜
    const garmentsAndFeet = catalog.items.filter((item: { slot: string }) => item.slot !== 'crown');
    expect(garmentsAndFeet).toHaveLength(1080);
    for (const item of garmentsAndFeet) {
      // 不带目录提示、只凭 ID 取：人物渲染器和图标走的正是这条路径
      const byId = getGarmentSpec(item.id)!;
      expect([byId.geometryId, byId.paletteId], item.id).toEqual([item.geometryId, item.paletteId]);
      expect([byId.primary, byId.accent, byId.shade], item.id).toEqual([item.color, item.accent, item.shade]);
      // 带上目录项：以目录为准，结果相同
      const hinted = getGarmentSpec(item.id, { slot: item.slot, geometryId: item.geometryId, color: item.color, accent: item.accent, shade: item.shade })!;
      expect([hinted.primary, hinted.accent, hinted.shade], item.id).toEqual([item.color, item.accent, item.shade]);
      if (item.slot === 'shoes') expect(byId.footwearCut, item.id).toBe(item.footwearCut);
      if (item.slot === 'socks') expect(byId.sockHeight, item.id).toBe(item.sockHeight);
      expect(isDesignGarment(item.id), item.id).toBe(true);
    }
    for (const id of ['dress_pink', 'dress_aurora', 'shirt_blue', 'dress_none', 'top_none', 'hat_green', 'shoes_pink', 'socks_white']) expect(isDesignGarment(id), id).toBe(false);
    // 旧连衣裙不被猜成某个新款：带上目录项时只有目录给的颜色，没有款式，也就不会被新款的画法顶掉
    for (const id of ['dress_pink', 'dress_fairy_forest', 'shirt_blue']) {
      const legacy = diskItem(id);
      const spec = getGarmentSpec(id, { slot: legacy.slot as ClothingSlot, color: legacy.color, accent: legacy.accent, shade: legacy.shade })!;
      expect(spec.design, id).toBeUndefined();
      expect([spec.primary, spec.accent], id).toEqual([legacy.color, legacy.accent]);
      expect(spec.geometryId, id).toBe(id);
    }
    // 首配色的三款免费连衣裙是草莓色（P01）
    for (const id of ['dress_galaxy_ball', 'dress_rainbow_ribbons', 'dress_strawberry_ruffles']) {
      expect(getGarmentSpec(id)!.primary, id).toBe(CLOTHING_PALETTES.P01.primary);
    }
  });

  it('1244 条都在磁盘目录里，穿到人物身上时每一条都按自己的 ID 和颜色画出来；同一款的两种配色画出来不一样', () => {
    const entries = [...catalog.items, ...catalog.hairStyles, ...catalog.hairColors, ...catalog.handhelds];
    expect(entries).toHaveLength(1244);
    for (const item of entries) {
      const disk = diskItem(item.id);
      expect(disk.none, item.id).not.toBe(true);
      expect([disk.color, disk.accent, disk.shade], item.id).toEqual([item.color, item.accent, item.shade]);
      if (item.slot === 'wand') continue;
      const svg = stripIds(renderCharacterSVG(look(wearing(item.slot, item.id)), content, { facing: 'down', still: true }));
      if (['dress', 'top', 'bottom', 'outerwear'].includes(item.slot)) expect(svg, item.id).toContain(`data-garment="${item.id}"`);
      if (item.slot === 'crown') expect(svg, item.id).toContain(`data-headwear="${item.geometryId}"`);
      expect(svg, item.id).toContain(item.color!);
    }
    for (const design of catalog.baseDesigns) {
      if (!design.palettes.length) continue;
      const shapes = idsOf(design).map((id) => stripIds(renderCharacterSVG(look(wearing(design.slot, id)), content, { facing: 'down', still: true })));
      expect(new Set(shapes).size, design.geometryId).toBe(shapes.length);
    }
    // 110 件衣装在男女两种身形下各画出 110 种不同的正面（款式之间的差别不止是颜色）
    for (const bodyType of ['girl', 'boy'] as const) {
      const shapes = catalog.baseDesigns.filter((d) => ['dress', 'top', 'bottom', 'outerwear'].includes(d.slot)).map((d) =>
        stripIds(renderCharacterSVG(look(wearing(d.slot, d.geometryId), bodyType), content, { facing: 'down', still: true })));
      expect(new Set(shapes).size, bodyType).toBe(110);
    }
  });

  it('图标：178 个基础款在每一种配色下都有图标（1240 个），同一配色下不同款两两不同，同一款不同配色也两两不同；4 个渐变发色各有一张色卡', () => {
    const iconOf = (id: string): string => renderItemIconSVG(diskItem(id), 54);
    let total = 0;
    const firstPalette = new Map<string, string[]>();
    for (const design of catalog.baseDesigns) {
      const icons = idsOf(design).map((id) => {
        const svg = iconOf(id);
        total += 1;
        // 真的画了东西：有名字、有图形元素；发夹、发箍这类细小的款也至少两笔
        expect(svg.startsWith('<svg'), id).toBe(true);
        expect(svg, id).toContain(`aria-label="${diskItem(id).zh}"`);
        expect(count(svg, /<(path|ellipse|circle|rect|polygon)\b/g), id).toBeGreaterThanOrEqual(2);
        return stripIds(svg);
      });
      expect(new Set(icons).size, design.geometryId).toBe(icons.length);
      firstPalette.set(design.group, [...(firstPalette.get(design.group) ?? []), icons[0]!]);
    }
    expect(total).toBe(1240);
    for (const [group, icons] of firstPalette) expect(new Set(icons).size, group).toBe(icons.length);
    const tints = catalog.hairColors.map((c: { id: string }) => iconOf(c.id));
    expect(new Set(tints.map(stripIds)).size).toBe(4);
    for (const tint of tints) expect(count(tint, /<stop\b/g), 'gradient swatch').toBeGreaterThanOrEqual(2);
    // 旧连衣裙、旧帽子、旧发型沿用原来的 60×60 小图，不走「穿在假人身上裁一块」
    for (const id of ['dress_pink', 'dress_aurora', 'crown_pearl', 'hair_bob']) {
      expect(iconOf(id), id).toContain('viewBox="0 0 60 60"');
      expect(wornKindOf(diskItem(id)), id).toBeNull();
    }
    // 经典鞋也用人物穿戴层，60×60 外框内只裁脚部。
    for (const id of ['shoes_pink', 'shoes_rainboots', 'shoes_high_canvas_p03']) {
      const icon = iconOf(id);
      expect(wornKindOf(diskItem(id)), id).toBe('shoes');
      expect(icon, id).toContain('viewBox="0 0 60 60"');
      expect(icon.match(new RegExp(`class="layer-shoe" data-shoe="${id}"`, 'g')), id).toHaveLength(2);
    }
    expect(wornKindOf(diskItem('shoes_none'))).toBeNull();
    expect(iconOf('dress_pink')).not.toBe(iconOf('dress_galaxy_ball'));
    expect(wornKindOf(diskItem('dress_galaxy_ball'))).toBe('dress');
    expect(wornKindOf(diskItem('socks_over_knee_star_p03'))).toBe('socks');
  });

  it('旧连衣裙 / shirt_blue 里面配 55 号外套：里面照原来的画法，只有外套这一组衣身叠在外面，不会被换成别的裙子', () => {
    const legacyDresses = (JSON.parse(readFileSync(new URL('../../../public/content/items.json', import.meta.url), 'utf8')) as { items: Array<{ id: string; slot: string; none?: boolean }> })
      .items.filter((item) => item.slot === 'dress' && !item.none && !isDesignGarment(item.id)).map((item) => item.id);
    expect(legacyDresses).toHaveLength(36);
    expect(legacyDresses).toContain('shirt_blue');
    const outerwears = catalog.baseDesigns.filter((d) => d.slot === 'outerwear').map((d) => d.geometryId);
    expect(outerwears).toHaveLength(18);
    const check = (inner: string, outer: string, facing: 'down' | 'right' | 'up', pose: 'stand' | 'sit', bodyType: 'girl' | 'boy' = 'girl'): void => {
      const label = `${inner}+${outer} ${facing} ${pose} ${bodyType}`;
      const svg = renderCharacterSVG(look({ dress: inner, outerwear: outer }, bodyType), content, { facing, pose, still: true });
      expect(svg, label).toContain('layer-legacy-inner');
      // 里面没有按款式表另画一件：全图只有外套这一组衣身，也没有新款的裤筒
      expect(count(svg, /class="layer-garment /g), label).toBe(1);
      expect(svg, label).not.toContain('rig-tube');
      expect(svg, label).not.toContain('layer-modern-clothing');
      // 外套衣身排在旧衣身之后（盖在它外面），而且就是这一件
      const bodyClass = facing === 'down' ? 'class="layer-dress' : facing === 'right' ? 'class="layer-side-body' : 'class="layer-back-body';
      const innerBodyAt = svg.indexOf(bodyClass, svg.indexOf('layer-legacy-inner'));
      expect(innerBodyAt, label).toBeGreaterThan(-1);
      expect(svg.indexOf(`data-geometry="${outer}"`), label).toBeGreaterThan(innerBodyAt);
      // 外套袖片绑在手臂节点里，和纯新款时一样多
      const modernOnly = renderCharacterSVG(look({ top: 'top_plain_star', bottom: 'bottom_jeans_straight', dress: EMPTY_SLOT_IDS.dress, outerwear: outer }), content, { facing, pose, still: true });
      expect(count(svg, new RegExp(`data-garment="${outer}"`, 'g')), label).toBe(count(modernOnly, new RegExp(`data-garment="${outer}"`, 'g')));
    };
    for (const inner of legacyDresses) for (const facing of ['down', 'right', 'up'] as const) check(inner, 'outerwear_denim', facing, 'stand');
    for (const outer of outerwears) for (const facing of ['down', 'right', 'up'] as const) for (const pose of ['stand', 'sit'] as const) check('dress_pink', outer, facing, pose);
    for (const facing of ['down', 'right', 'up'] as const) {
      check('shirt_blue', 'outerwear_puffer', facing, 'stand', 'boy');
      check('dress_aurora', 'outerwear_cape_star', facing, 'stand', 'boy');
    }
    // 旧造型自己（没有外套）照旧不经过这条路
    const pure = renderCharacterSVG(look({ dress: 'dress_pink' }), content, { facing: 'down', still: true });
    expect(pure).not.toContain('layer-legacy-inner');
    expect(count(pure, /class="layer-garment /g)).toBe(0);
  });
});
