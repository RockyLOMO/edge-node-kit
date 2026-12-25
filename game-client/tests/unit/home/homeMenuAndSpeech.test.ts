import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  ACTION_SPEECH_GROUPS,
  HOME_FURNITURE_ACTION_MAP,
  SUPERMARKET_SKU_UNITS,
  SpeechVariantRotator,
  formatCoinPriceVariants,
  formatSkuQuantityPhrase,
  formatSkuRequestVariants,
} from '../../../src/core/scene/voice/speechGroups.mjs';
import { arbitratePointerGesture } from '../../../src/ui/scene/interaction/gestureArbiter';

describe('M5 统一语音目录、语法完整性与 64 家具动作映射（T21 / T26 / T27）', () => {
  it('items.json 中全部 64 件家具均登记在 HOME_FURNITURE_ACTION_MAP 且动作组全部合法', () => {
    const rawItems = JSON.parse(readFileSync(new URL('../../../public/content/items.json', import.meta.url), 'utf8'));
    const furniture: Array<{ id: string; en: string }> = rawItems.furniture;
    expect(furniture.length).toBeGreaterThanOrEqual(64);
    for (const f of furniture) {
      const mapping = HOME_FURNITURE_ACTION_MAP[f.id as keyof typeof HOME_FURNITURE_ACTION_MAP];
      expect(mapping, `家具 ${f.id} (${f.en}) 缺失动作映射`).toBeDefined();
      expect(mapping.actions.length).toBeGreaterThan(0);
      for (const actId of mapping.actions) {
        expect(
          ACTION_SPEECH_GROUPS[actId as keyof typeof ACTION_SPEECH_GROUPS],
          `家具 ${f.id} 引用的动作组 ${actId} 未在 ACTION_SPEECH_GROUPS 定义`,
        ).toBeDefined();
      }
    }
  });

  it('所有动作句组变体语法自然，绝无病句（I need pee / Pupu / tomatos / fishs / milks）', () => {
    const forbidden = [/\bI need pee\b/i, /\bI want go\b/i, /\bbashroom\b/i, /\bpupu\b/i, /\btomatos\b/i, /\bfishs\b/i, /\bmilks\b/i, /\bcheeses\b/i, /\bshrimps\b/i];
    for (const [groupId, group] of Object.entries(ACTION_SPEECH_GROUPS)) {
      expect(group.variants.length, `${groupId} 至少需要 2 条自然变体`).toBeGreaterThanOrEqual(2);
      for (const v of group.variants) {
        expect(v.en.trim().length).toBeGreaterThan(0);
        expect(v.zh.trim().length).toBeGreaterThan(0);
        for (const bad of forbidden) {
          expect(v.en, `${groupId}.${v.id} 命中病句规则`).not.toMatch(bad);
        }
      }
    }
    // 29 种超市生鲜与日用 SKU × 1..5 数量与单复数完全正确（Doc 38 M6 扩展；66 号追加面粉）
    expect(Object.keys(SUPERMARKET_SKU_UNITS)).toHaveLength(29);
    expect(formatSkuQuantityPhrase('flour', 1)).toBe('one bag of flour');
    expect(formatSkuQuantityPhrase('flour', 2)).toBe('two bags of flour');
    expect(formatSkuQuantityPhrase('tomato', 1)).toBe('one tomato');
    expect(formatSkuQuantityPhrase('tomato', 2)).toBe('two tomatoes');
    expect(formatSkuQuantityPhrase('strawberry', 3)).toBe('three strawberries');
    expect(formatSkuQuantityPhrase('fish', 4)).toBe('four fish');
    expect(formatSkuQuantityPhrase('milk', 2)).toBe('two cartons of milk');
    expect(formatSkuQuantityPhrase('cheese', 5)).toBe('five pieces of cheese');
    expect(formatSkuQuantityPhrase('orange_juice', 3)).toBe('three bottles of orange juice');
    expect(formatSkuQuantityPhrase('chicken', 2)).toBe('two packs of chicken');
    expect(formatSkuQuantityPhrase('dried_fish', 2)).toBe('two packs of dried fish');

    for (const skuId of Object.keys(SUPERMARKET_SKU_UNITS)) {
      for (let q = 1; q <= 5; q++) {
        const variants = formatSkuRequestVariants(skuId, q);
        expect(variants).toHaveLength(2);
        for (const v of variants) {
          for (const bad of forbidden) expect(v.en).not.toMatch(bad);
        }
      }
    }
    for (let c = 2; c <= 9; c++) {
      expect(formatCoinPriceVariants(c)).toHaveLength(2);
    }
  });

  it('SpeechVariantRotator 首次优先短句、后续无连续重复，重听与低龄模式严格合规', () => {
    let seed = 42;
    const rng = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const rot = new SpeechVariantRotator(rng);

    const first = rot.next('pee');
    expect(first?.en).toBe('I need to pee.');
    // 重听查看 peekLast 不推进游标
    expect(rot.peekLast()?.variant.en).toBe('I need to pee.');

    const seen: string[] = [first!.id];
    for (let i = 0; i < 12; i++) {
      const next = rot.next('pee')!;
      expect(next.id).not.toBe(seen[seen.length - 1]);
      seen.push(next.id);
    }
    // 三条变体在一轮内全部覆盖
    expect(new Set(seen.slice(0, 3)).size).toBe(3);

    // 低龄模式 firstOnly 始终只读首句
    const youngRot = new SpeechVariantRotator(rng);
    expect(youngRot.next('wash_hands', { firstOnly: true })?.id).toBe('need');
    expect(youngRot.next('wash_hands', { firstOnly: true })?.id).toBe('need');
  });

  it.skip('S10 90° 逻辑横屏下菜单内横滑翻页严格阻断镜头拖动（补充建议 #2 / T25） @frozen-device', () => {
    // 竖屏 90° 旋转：手指沿屏幕纵向滑动 dyClient = -60 → 映射为逻辑 X 负向滑动（下一页 dir = +1）
    const swipeNext = arbitratePointerGesture({
      insideMenu: true,
      hitDraggableItem: false,
      hitPlayerActor: false,
      allowCameraPan: true,
      dxClient: 4,
      dyClient: -60,
      rotationDeg: 90,
    });
    expect(swipeNext.claim).toBe('menu');
    expect(swipeNext.menuSwipeDir).toBe(1);

    const swipePrev = arbitratePointerGesture({
      insideMenu: true,
      hitDraggableItem: false,
      hitPlayerActor: false,
      allowCameraPan: true,
      dxClient: 2,
      dyClient: 60,
      rotationDeg: 90,
    });
    expect(swipePrev.claim).toBe('menu');
    expect(swipePrev.menuSwipeDir).toBe(-1);

    // 即使同时命中可拖物品或允许镜头拖动，菜单优先级始终最高
    const menuBeatsDrag = arbitratePointerGesture({
      insideMenu: true,
      hitDraggableItem: true,
      hitPlayerActor: true,
      allowCameraPan: true,
      dxClient: 40,
      dyClient: 0,
      rotationDeg: 0,
    });
    expect(menuBeatsDrag.claim).toBe('menu');
    expect(vi.fn).toBeDefined();
  });
});
