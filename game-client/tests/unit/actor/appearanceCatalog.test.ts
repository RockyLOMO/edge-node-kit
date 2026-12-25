/**
 * 52 号 M2 / T03 / T06 / T07：统一外观目录完整性、L3 无重名校验、定价/套餐/折扣规则与玩家外观防绕过。
 */
import { describe, expect, it } from 'vitest';
import {
  BEAUTY_SERVICE_BY_ID,
  BEAUTY_SERVICE_CATALOG,
  BLUSH_CATALOG,
  EYE_COLOR_CATALOG,
  EYESHADOW_CATALOG,
  FULL_MAKEUP_BUNDLE_PRICE,
  HAIR_COLOR_CATALOG,
  HAIRSTYLE_CATALOG,
  LIPS_CATALOG,
  SKIN_CATALOG,
  quoteBeautyServices,
  resolveBeautyService,
} from '../../../../shared/actor/appearance';
import { applyAction, createNewSave } from '../../../src/core/rules';
import { GRADIENT_HAIR_COLORS, HAIR_DESIGNS } from '../../../src/renderers/actor/hairArt';
import { loadContent } from '../../helpers';

describe('52 号 T03 / T06 / T07: 统一外观目录与防绕过规则', () => {
  const content = loadContent();

  it('T03 + 补充 #1：4 肤色 / 4 瞳色 / 39 发型 / 14 发色 / 23 妆容全部与 items.json 源一致且无重名撞车', () => {
    expect(SKIN_CATALOG).toHaveLength(4);
    expect(EYE_COLOR_CATALOG).toHaveLength(4);
    // 55 号 §5.12：新增 24 款发型（男孩推荐 12 + 女孩推荐 12）和 4 款双色渐变发色，全部复用 52 号的服务规则
    expect(HAIRSTYLE_CATALOG).toHaveLength(39);
    expect(HAIR_COLOR_CATALOG).toHaveLength(14);
    expect(LIPS_CATALOG).toHaveLength(8);
    expect(BLUSH_CATALOG).toHaveLength(7);
    expect(EYESHADOW_CATALOG).toHaveLength(8);
    // 全部服务 ID 必须 100% 唯一，绝不让瞳色与眼影撞 ID
    expect(BEAUTY_SERVICE_BY_ID.size).toBe(BEAUTY_SERVICE_CATALOG.length);

    // 补充 #1：39 款发型 canonical English 必须完全互异（L3 展示全部 39 款绝无歧义）
    const hairEnSet = new Set(HAIRSTYLE_CATALOG.map((h) => h.en.toLowerCase()));
    expect(hairEnSet.size).toBe(39);
    expect(HAIRSTYLE_CATALOG.find((h) => h.id === 'hair_bob')?.en).toBe('bob hair');
    expect(HAIRSTYLE_CATALOG.find((h) => h.id === 'hair_boy_short')?.en).toBe('short hair');
    expect(HAIRSTYLE_CATALOG.find((h) => h.id === 'hair_boy_curly')?.en).toBe('curly short hair');
    expect(HAIRSTYLE_CATALOG.find((h) => h.id === 'hair_short_curls')?.en).toBe('short curls');

    // 14 款发色唯一，且所有眼影英文不与瞳色混淆
    expect(new Set(HAIR_COLOR_CATALOG.map((c) => c.en.toLowerCase())).size).toBe(14);
    const eyeSet = new Set(EYE_COLOR_CATALOG.map((e) => e.en.toLowerCase()));
    for (const sh of EYESHADOW_CATALOG) {
      expect(eyeSet.has(sh.en.toLowerCase())).toBe(false);
    }

    // 每一项 itemId 都真实存在于 items.json 且 assetId 一致（canonical English 以 shared/actor/appearance.ts 为唯一权威源）
    for (const entry of [...HAIRSTYLE_CATALOG, ...HAIR_COLOR_CATALOG, ...LIPS_CATALOG, ...BLUSH_CATALOG, ...EYESHADOW_CATALOG]) {
      const item = content.item(entry.itemId!);
      expect(item, `items.json 缺少 ${entry.itemId}`).toBeDefined();
      expect(item!.assetId).toBe(entry.assetId);
      expect(entry.en.length).toBeGreaterThan(0);
      expect(entry.assetId, entry.id).toBe(`item.${entry.itemId}`);
    }
  });

  it('55 号 §5.12：目录里的 24 款新发型和 4 款渐变发色与款式表逐项一致，美容院服务价和动作种类就是款式表里写的那两个', () => {
    const hair = new Map(HAIRSTYLE_CATALOG.map((e) => [e.id, e]));
    const color = new Map(HAIR_COLOR_CATALOG.map((e) => [e.id, e]));
    expect(HAIR_DESIGNS).toHaveLength(24);
    for (const design of HAIR_DESIGNS) {
      const entry = hair.get(design.geometryId);
      expect(entry, design.geometryId).toBeDefined();
      expect(entry!.en).toBe(design.en.toLowerCase());
      expect(entry!.zh).toBe(design.zh);
      expect(entry!.starterAvailable).toBe(design.starter);
      expect(entry!.servicePrice).toBe(design.servicePrice);
      expect(entry!.actionKind).toBe(design.actionKind);
      expect(entry!.ownershipPolicy).toBe('service_only');
      // 美容院服务按同一套价格和动作提供这一款
      const service = resolveBeautyService(`svc:${design.geometryId}`);
      expect(service?.price, design.geometryId).toBe(design.servicePrice);
      expect(service?.actionKind, design.geometryId).toBe(design.actionKind);
      expect(service?.targetId, design.geometryId).toBe(design.geometryId);
    }
    expect(GRADIENT_HAIR_COLORS).toHaveLength(4);
    for (const tint of GRADIENT_HAIR_COLORS) {
      const entry = color.get(tint.geometryId);
      expect(entry, tint.geometryId).toBeDefined();
      expect(entry!.en).toBe(tint.en.toLowerCase());
      expect(entry!.zh).toBe(tint.zh);
      expect(entry!.swatch).toBe(tint.color);
      expect(entry!.servicePrice).toBe(tint.price);
      expect(entry!.starterAvailable).toBe(false);
      expect(resolveBeautyService(`svc:${tint.geometryId}`)?.price).toBe(12);
    }
  });

  it('T06：全套妆容 8 币优惠（卸妆不享套价）、同槽互斥、当前外观 no-op 拒绝、Lv.3 满 20 减 5、历史别名 dye_rainbow 归一 8 币', () => {
    const curLook = { hairStyle: 'hair_long', hairColor: 'hairc_yellow', eyes: 'violet', lips: 'lips_natural', blush: 'blush_pink', eyeshadow: 'eyes_none' };

    // 历史别名 dye_rainbow 归一为紫色 8 币
    const legacy = resolveBeautyService('dye_rainbow');
    expect(legacy?.id).toBe('svc:hairc_purple');
    expect(legacy?.price).toBe(8);

    // 三槽非卸妆全套妆容 = 8 币（单买 3×3=9）
    const bundle = quoteBeautyServices(['svc:lips_red', 'svc:blush_peach', 'svc:eyes_gold'], curLook);
    expect(bundle.ok).toBe(true);
    expect(bundle.bundleDiscount).toBe(1);
    expect(bundle.total).toBe(FULL_MAKEUP_BUNDLE_PRICE);

    // 含卸妆项不享全套优惠
    const withRemover = quoteBeautyServices(['svc:lips_red', 'svc:blush_none', 'svc:eyes_gold'], curLook);
    expect(withRemover.ok).toBe(true);
    expect(withRemover.bundleDiscount).toBe(0);
    expect(withRemover.total).toBe(6);

    // 同一部位选两项被拒
    const dupSlot = quoteBeautyServices(['svc:hair_bob', 'svc:hair_twin'], curLook);
    expect(dupSlot.ok).toBe(false);

    // 与当前外观相同拒绝收费（洗护可重复例外）
    expect(quoteBeautyServices(['svc:hair_long'], curLook).ok).toBe(false);
    expect(quoteBeautyServices(['wash_bubble'], curLook).ok).toBe(true);

    // 多区执行顺序严格按 wash → style → color → makeup 排序（补充 #3），Lv.3 满 20 减 5
    const multi = quoteBeautyServices(['svc:lips_red', 'svc:hairc_pink', 'svc:hair_curly', 'wash_bubble'], curLook, { mathCheckoutLevel: 3 });
    expect(multi.ok).toBe(true);
    expect(multi.orderedZones).toEqual(['wash', 'style', 'color', 'makeup']);
    expect(multi.subtotal).toBe(4 + 10 + 8 + 3);
    expect(multi.mathDiscount).toBe(5);
    expect(multi.total).toBe(20);
  });

  it('T07：玩家 setOutfit 不得绕过修改 hairStyle/hairColor；setAppearance 只允许免费改肤色不得改瞳色；NPC 历史任务不受阻断', () => {
    const save = createNewSave(
      {
        characterId: 'c_test_bypass',
        nickname: '小星',
        appearance: { skin: 'peach', eyes: 'violet' },
        outfit: {
          hairStyle: 'hair_long', hairColor: 'hairc_yellow', dress: 'dress_pink', shoes: 'shoes_pink',
          socks: 'socks_none', gloves: 'gloves_none', crown: 'crown_gold', bag: 'bag_none',
          wings: 'wings_none', wand: 'wand_none', lips: 'lips_natural', blush: 'blush_pink', eyeshadow: 'eyes_none',
        },
        themeId: 'strawberry',
        petKind: 'rabbit',
        petName: '雪球',
      },
      content,
      Date.now(),
    );
    const ctx = { now: Date.now(), journal: [] };

    // 试图用普通 setOutfit 改裙子 + 偷换发型/发色：裙子允许，发型与发色必须被守住
    applyAction(
      save,
      { type: 'setOutfit', subject: 'self', outfit: { ...save.profile.outfit, dress: 'dress_blue', hairStyle: 'hair_twin', hairColor: 'hairc_pink' } },
      content,
      ctx,
    );
    expect(save.profile.outfit.dress).toBe('dress_blue');
    expect(save.profile.outfit.hairStyle).toBe('hair_long');
    expect(save.profile.outfit.hairColor).toBe('hairc_yellow');

    // 试图用普通 setAppearance 改肤色 + 偷换瞳色：肤色免费成功，瞳色必须被守住
    applyAction(save, { type: 'setAppearance', appearance: { skin: 'honey', eyes: 'blue' } }, content, ctx);
    expect(save.profile.appearance.skin).toBe('honey');
    expect(save.profile.appearance.eyes).toBe('violet');

    // 权威美容院服务提交可以合法修改发型/发色/瞳色（含 service_only 付费项，不在 ownedItems 里）
    applyAction(save, { type: 'applyBeautyService', patch: { hairStyle: 'hair_textured', hairColor: 'hairc_ocean', lips: 'lips_purple', eyes: 'blue' } }, content, ctx);
    expect(save.profile.outfit.hairStyle).toBe('hair_textured');
    expect(save.profile.outfit.hairColor).toBe('hairc_ocean');
    expect(save.profile.outfit.lips).toBe('lips_purple');
    expect(save.profile.appearance.eyes).toBe('blue');

    // 做了美容院 service_only 发型/发色/妆容后，回家在衣柜普通换衣服仍必须正常放行，且保持美容院外观不被覆盖或误报 NOT_OWNED
    applyAction(save, { type: 'setOutfit', subject: 'self', outfit: { ...save.profile.outfit, dress: 'dress_pink', socks: 'socks_crew_stripes' } }, content, ctx);
    expect(save.profile.outfit.dress).toBe('dress_pink');
    expect(save.profile.outfit.socks).toBe('socks_crew_stripes');
    expect(save.profile.outfit.hairStyle).toBe('hair_textured');
    expect(save.profile.outfit.hairColor).toBe('hairc_ocean');
    expect(save.profile.outfit.lips).toBe('lips_purple');
    // 若试图绕过美容院或购买直接改穿未拥有的 lips_berry，仍必须按 NOT_OWNED 拒绝
    expect(() => applyAction(save, { type: 'setOutfit', subject: 'self', outfit: { ...save.profile.outfit, lips: 'lips_berry' } }, content, ctx)).toThrow(/还没有这件物品哦|NOT_OWNED/);

    // 实名 NPC 历史任务 setOutfit 不受玩家付费拦截
    const claireBase = content.npcs.get('claire')!.look.outfit;
    applyAction(save, { type: 'setOutfit', subject: 'claire', outfit: { ...claireBase, hairStyle: 'hair_twin' } }, content, ctx);
    expect(save.npcs.outfits.claire.hairStyle).toBe('hair_twin');
  });
});
