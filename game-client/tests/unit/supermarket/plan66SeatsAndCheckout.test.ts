/**
 * 66 号实拍与探针追加回归（全部 RED → GREEN）：
 * 1. 现代分体服装（top+bottom / 长裤）正身坐姿：必须有 is-seated-front + data-pose="sit" 契约标记、屈膝裤筒连续无接缝、手臂在衣身之后搭在膝上；
 * 2. 餐桌椅坐姿 visualSortY 小于餐桌 sortY，让人物自然坐在桌边而不是浮在整张桌面前面；
 * 3. 马桶冲水 / 洗手台 / 烘干机气泡锚点抬到人物头顶上方，不压脸、不压手；
 * 4. 加购环保袋结账契约：goods 只含真实商品（不把 eco_bag 混进 service 导致服务端 400 / 本地 UNKNOWN_ITEM），
 *    袋费统一按 packing.buyShoppingBags × carry.shopping_bag 单价计入弹窗总额与本地规则 total 校验。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { humanActorInnerMarkup } from '../../../src/ui/scene/actor/worldActorNode';
import { MARKET_STATION_LAYOUT } from '../../../src/core/scene/supermarket/marketLayout';
import { marketSeatSpecForStation } from '../../../src/core/scene/supermarket/marketSeats';
import { applyAction } from '../../../src/core/rules';
import type { Action, RuleContext } from '../../../src/core/types';
import { buildCheckoutPackingPlan } from '../../../../shared/inventory/inventory';
import { computeSupermarketQuote, resolveSupermarketOffer } from '../../../src/core/scene/supermarket/marketCommerce';
import { physicalOfSave } from '../../../src/core/inventory/inventory';
import { freshSave, loadContent, NOW } from '../../helpers';
import { parseFakeSvg } from '../../fakeSvg';
import { parseSvgTransform } from '../../dynamic-visual/probes/anchors';

const content = loadContent();

describe('现代分体服装坐姿公共底层（图3 座椅抽象复用与裤装坐姿）', () => {
  const cases: Array<{ name: string; bodyType: 'boy' | 'girl'; outfit: Record<string, string> }> = [
    {
      name: 'boy jeans top+bottom',
      bodyType: 'boy',
      outfit: { dress: 'dress_none', top: 'top_plain_star', bottom: 'bottom_jeans_straight' },
    },
    {
      name: 'girl pants top+bottom',
      bodyType: 'girl',
      outfit: { dress: 'dress_none', top: 'top_plain_star', bottom: 'bottom_jeans_straight' },
    },
  ];

  for (const c of cases) {
    it(`${c.name}：坐姿有 is-seated-front + data-pose="sit"，腿屈膝且裤筒为连续路径、非站姿直腿`, () => {
      const save = freshSave(content);
      const outfit = { ...save.profile.outfit, ...c.outfit };
      const look = { appearance: { ...save.profile.appearance, bodyType: c.bodyType }, outfit };
      const inner = humanActorInnerMarkup(content, { look, seated: true, seatedFacing: 'down' });
      expect(inner).toContain('data-pose="sit"');
      expect(inner).toContain('is-seated-front');

      const legDs = [...inner.matchAll(/data-seated-leg="[^"]*" d="([^"]+)"/g)].map(m => m[1]!);
      expect(legDs.length, 'modern sit legs drawn via data-seated-leg').toBeGreaterThanOrEqual(2);
      for (const d of legDs) {
        // 屈膝三段式（hip -> knee -> sole），站姿直腿只有两顶点 L 一段直线
        expect(d.match(/L/g)?.length ?? 0, `seated leg must bend at knee: ${d}`).toBeGreaterThanOrEqual(2);
      }
      const sitTubes = [...inner.matchAll(/<path[^>]*data-part="sit"[^>]*>/g)].map(m => m[0]);
      expect(sitTubes.length, 'modern sit must draw continuous seated pant tubes').toBeGreaterThanOrEqual(2);
      for (const t of sitTubes) {
        expect(t).toContain('stroke-linejoin="round"');
        expect(t).toContain('stroke-linecap="round"');
      }

      const full = renderCharacterSVG(look, content, { pose: 'sit', facing: 'down' });
      expect(full).toContain('data-pose="sit"');
      // 站姿绝不能带坐姿标记
      const standInner = humanActorInnerMarkup(content, { look, seated: false });
      expect(standInner).not.toContain('data-pose="sit"');
    });
  }

  it('椅坐长裤按鞋口收边，侧面远腿和鞋完整排在近腿之前', () => {
    const { profile } = freshSave(content);
    const pairs = [
      { bottom: 'bottom_wide_leg', shoes: 'shoes_ankle_boot', fit: 'wide' },
      { bottom: 'bottom_turnup_p14', shoes: 'shoes_low_runner_p04', fit: 'rolled' },
      { bottom: 'bottom_turnup_p14', shoes: 'shoes_ankle_boot_p06', fit: 'tucked' },
      { bottom: 'bottom_jeans_straight', shoes: 'shoes_rainbow_boot', fit: 'tucked' },
    ];
    for (const { bottom, shoes, fit } of pairs) {
      const tucked = fit === 'tucked';
      const outfit = { ...profile.outfit, dress: 'dress_none', top: 'top_bow_shirt', bottom, shoes };
      for (const bodyType of ['boy', 'girl'] as const) for (const facing of ['right', 'left', 'down', 'up'] as const) {
        const look = { appearance: { ...profile.appearance, bodyType }, outfit };
        const art = parseFakeSvg(renderCharacterSVG(look, content, { pose: 'sit', facing }));
        const layers = art.querySelectorAll('[data-seated-pants],.layer-shoe');
        const side = facing === 'right' || facing === 'left';
        const order = layers.map(n => n.matches('.layer-shoe') ? 'shoe' : 'pant');
        const steps = side ? ['pant', 'shoe', 'pant', 'shoe'] : ['pant', 'pant', 'shoe', 'shoe'];
        expect(order, `${bottom} ${shoes} ${bodyType} ${facing}`).toEqual(tucked ? steps : steps.reverse());
        const pants = art.querySelectorAll('[data-seated-pants]');
        const feet = art.querySelectorAll('.layer-shoe');
        if (side) expect(pants.map(p => p.dataset.seatedPants)).toEqual(['b', 'a']);
        for (const [i, leg] of pants.entries()) {
          const edge = leg.querySelector('[data-part="sit"]')!;
          // 外轮廓正中两点是平口，末尾的侧视臀弧不计入裤缝。
          const xy = edge.getAttribute('d')!.split('A')[0].match(/-?\d+(?:\.\d+)?/g)!.map(Number);
          const mid = xy.length / 2;
          const hem = (xy[mid - 1] + xy[mid + 1]) / 2;
          const sole = parseSvgTransform(feet[i].getAttribute('transform'))!.f;
          const opening = sole + Number(feet[i].dataset.top);
          const hemWidth = Math.hypot(xy[mid] - xy[mid - 2], xy[mid + 1] - xy[mid - 1]);
          const thighWidth = Math.hypot(xy.at(-2)! - xy[0], xy.at(-1)! - xy[1]);
          expect(hem).toBeGreaterThan(opening);
          expect(Math.max(...xy.filter((_, j) => j % 2))).toBeLessThan(sole - 8);
          if (tucked) {
            expect(hem - opening).toBeCloseTo(4, 1);
            expect(hemWidth).toBeLessThan(thighWidth * .6);
            expect(hemWidth).toBeGreaterThan(thighWidth * .35);
          } else {
            expect(hemWidth).toBeCloseTo(thighWidth, 1);
            expect(sole - hem).toBeCloseTo(fit === 'wide' ? 9 : 10, 1);
          }
          const cuffs = leg.querySelectorAll('[data-pant-layer="cuff"]');
          expect(cuffs).toHaveLength(fit === 'rolled' ? 1 : 0);
          if (fit === 'rolled') {
            const band = cuffs[0].getAttribute('d')!.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
            expect(band.slice(2, 6)).toEqual(xy.slice(mid - 2, mid + 2));
          }
        }
      }
    }
  });

  it('character.ts 现代正身坐姿把 bodyArms 放在 garments.torso 之后（手搭膝上不藏衣后）', () => {
    const src = readFileSync(new URL('../../../src/renderers/actor/character.ts', import.meta.url), 'utf8');
    const idx = src.indexOf('<g class="layer-dress layer-modern-clothing');
    expect(idx).toBeGreaterThan(0);
    const block = src.slice(idx, idx + 900);
    expect(block).toContain('data-pose="sit"');
    expect(block).toContain('is-seated-front');
    const torsoIdx = block.indexOf('${garments.torso}');
    const lastArmsIdx = block.lastIndexOf('bodyArms(ctx)');
    expect(torsoIdx).toBeGreaterThan(0);
    expect(lastArmsIdx, 'bodyArms after torso in seated modern branch').toBeGreaterThan(torsoIdx);
  });
});

describe('餐桌坐姿层级与卫生间气泡锚点（66 号实拍不压脸/不压手）', () => {
  it('dining_table visualSortY 小于餐桌主体 sortY（人物在桌后围坐），马桶/长椅保持原层级', () => {
    const dining = marketSeatSpecForStation('dining_table')!;
    const tableAtY = MARKET_STATION_LAYOUT.dining_table.at.y;
    expect(Number(dining.visualSortY)).toBeLessThan(tableAtY);
    const toilet = marketSeatSpecForStation('restroom_toilet_w1')!;
    expect(Number(toilet.visualSortY)).toBe(MARKET_STATION_LAYOUT.restroom_toilet_w1.at.y + 4);
  });

  it('flush / 洗手台 / 烘干机气泡锚在人物头顶上方，不用 st.y - 64 / st.y - 68 压脸压手', () => {
    const src = readFileSync(new URL('../../../src/scenes/supermarket/supermarket.ts', import.meta.url), 'utf8');
    const flushIdx = src.indexOf("line.en, line.zh, icon, 'toilet'");
    expect(flushIdx).toBeGreaterThan(0);
    const flushPre = src.slice(Math.max(0, flushIdx - 360), flushIdx);
    expect(flushPre).not.toContain('st.y - 64');
    expect(flushPre).toContain('MARKET_HEAD_OFFSET');

    const washIdx = src.indexOf("'Wash my hands!'");
    expect(washIdx).toBeGreaterThan(0);
    const washPre = src.slice(Math.max(0, washIdx - 320), washIdx);
    expect(washPre).not.toContain('st.y - 68');
    expect(washPre).toContain('MARKET_HEAD_OFFSET');

    const dryIdx = src.indexOf("'Warm hand dryer!'");
    expect(dryIdx).toBeGreaterThan(0);
    const dryPre = src.slice(Math.max(0, dryIdx - 320), dryIdx);
    expect(dryPre).not.toContain('st.y - 68');
    expect(dryPre).not.toContain('st.y - 64');
    expect(dryPre).toContain('MARKET_HEAD_OFFSET');
  });
});

describe('加购环保袋结账契约（线上 400 与本地 UNKNOWN_ITEM 根治）', () => {
  it('checkoutShoppingBagFee 按 BAG_DEF_MAP carry.shopping_bag 权威单价计算并夹在 0..2', async () => {
    const inv = await import('../../../../shared/inventory/inventory') as unknown as {
      checkoutShoppingBagFee?: (n: number | undefined) => number;
      BAG_DEF_MAP: ReadonlyMap<string, { price: number }>;
    };
    expect(typeof inv.checkoutShoppingBagFee, '导出 checkoutShoppingBagFee').toBe('function');
    const price = inv.BAG_DEF_MAP.get('carry.shopping_bag')!.price;
    expect(inv.checkoutShoppingBagFee!(0)).toBe(0);
    expect(inv.checkoutShoppingBagFee!(undefined)).toBe(0);
    expect(inv.checkoutShoppingBagFee!(1)).toBe(price);
    expect(inv.checkoutShoppingBagFee!(2)).toBe(2 * price);
    expect(inv.checkoutShoppingBagFee!(-3)).toBe(0);
    expect(inv.checkoutShoppingBagFee!(9)).toBe(2 * price);
  });

  it('checkoutPayableSubtotal = 商品小计 + 环保袋费，goods 不含 eco_bag 时弹窗总额与 grandTotal 一致', async () => {
    const mod = await import('../../../src/activities/supermarket/checkoutCounter') as unknown as {
      checkoutPayableSubtotal?: (items: readonly { price: number; qty: number }[], packing?: { buyShoppingBags?: number }) => number;
    };
    expect(typeof mod.checkoutPayableSubtotal, '导出 checkoutPayableSubtotal').toBe('function');
    expect(mod.checkoutPayableSubtotal!([{ price: 3, qty: 2 }, { price: 5, qty: 1 }], { buyShoppingBags: 1 })).toBe(12);
    expect(mod.checkoutPayableSubtotal!([{ price: 3, qty: 2 }], { buyShoppingBags: 0 })).toBe(6);
  });

  it('本地 rules.ts checkoutPurchase：goods 纯商品 + packing.buyShoppingBags 时按商品+袋费扣款并新建购物袋，少算袋费的 total 被拒', async () => {
    const save = freshSave(content);
    const candidates = ['apple', 'milk', 'banana', 'bread', 'egg', 'juice', 'yogurt', 'cheese', 'orange'];
    const available = candidates.filter(id => Boolean(resolveSupermarketOffer('pantry', id, content)))
      .sort((a, b) => resolveSupermarketOffer('pantry', a, content)!.unitPrice - resolveSupermarketOffer('pantry', b, content)!.unitPrice);
    expect(available.length).toBeGreaterThanOrEqual(3);
    const phys = physicalOfSave(save);
    let goodsQty: Array<{ id: string; kind: 'pantry'; qty: number }> = [];
    let usePlan: { buyShoppingBags: number; allocations: unknown[] } | null = null;
    outer: for (const skuCount of [3, 4, 5, 6]) {
      for (const per of [2, 3, 4, 5]) {
        const trial = available.slice(0, skuCount).map(id => {
          const offer = resolveSupermarketOffer('pantry', id, content)!;
          return { id, kind: 'pantry' as const, qty: Math.min(per, offer.maxQty) };
        });
        const q = computeSupermarketQuote(trial, { content, ownedThemes: save.inventory.ownedThemes });
        if (!q.ok || q.total > 40) continue;
        const p = buildCheckoutPackingPlan(phys, q.lines.filter(l => l.kind === 'pantry') as never, { mapId: 'supermarket', allowNewShoppingBags: 1, usePickupCounter: false } as never) as unknown as { buyShoppingBags: number; allocations: unknown[] };
        if (p.buyShoppingBags >= 1) {
          goodsQty = trial;
          usePlan = p;
          break outer;
        }
      }
    }
    expect(usePlan, 'valid packing plan with >=1 new bag found').not.toBeNull();
    const quoteFinal = computeSupermarketQuote(goodsQty, { content, ownedThemes: save.inventory.ownedThemes });
    expect(quoteFinal.ok).toBe(true);

    const inv = await import('../../../../shared/inventory/inventory') as unknown as { checkoutShoppingBagFee: (n: number | undefined) => number };
    const bagFee = inv.checkoutShoppingBagFee(usePlan!.buyShoppingBags);
    const expectedTotal = quoteFinal.total + bagFee;
    expect(expectedTotal).toBeLessThanOrEqual(save.inventory.coins);

    let lastErr = '';
    const runCheckout = (target: ReturnType<typeof freshSave>, total: number, orderId: string): boolean => {
      const ctx: RuleContext = { now: NOW, journal: [] };
      lastErr = '';
      try {
        applyAction(target, {
          type: 'checkoutPurchase',
          scene: 'supermarket',
          orderId,
          goods: goodsQty,
          total,
          paidCash: { ...(((target.inventory as unknown as { cashWallet?: Record<string, number> }).cashWallet) ?? { coin_1: target.inventory.coins }) } as never,
          packing: { buyShoppingBags: usePlan!.buyShoppingBags, allocations: usePlan!.allocations },
        } as unknown as Action, content, ctx);
        return true;
      } catch (e) {
        lastErr = String((e as Error)?.message ?? e);
        return false;
      }
    };

    const tamperSave = freshSave(content);
    const tamperCoinsBefore = tamperSave.inventory.coins;
    const tamperOk = runCheckout(tamperSave, quoteFinal.total, 'eco_bag_tamper_1');
    expect(tamperOk, `少算袋费的 total 必须被拒，实际返回 ok，lastErr=${lastErr}`).toBe(false);
    expect(lastErr).toContain('不一致');;
    expect(tamperSave.inventory.coins).toBe(tamperCoinsBefore);

    const coinsBefore = save.inventory.coins;
    const bagsBefore = physicalOfSave(save).bags.length;
    const okPay = runCheckout(save, expectedTotal, 'eco_bag_ok_1');
    expect(okPay, `合法总价含袋费应通过本地结算，lastErr=${lastErr}`).toBe(true);
    expect(save.inventory.coins).toBe(coinsBefore - expectedTotal);
    expect(physicalOfSave(save).bags.length).toBe(bagsBefore + usePlan!.buyShoppingBags);
  });

  it('supermarket.ts startRealCheckout 不再把 kind:service 的 eco_bag 塞进 items/goods', () => {
    const src = readFileSync(new URL('../../../src/scenes/supermarket/supermarket.ts', import.meta.url), 'utf8');
    const i = src.indexOf('const startRealCheckout = ');
    expect(i).toBeGreaterThan(0);
    const end = src.indexOf('const startJob =', i);
    const body = src.slice(i, end);
    expect(body).not.toContain("id: 'eco_bag'");
    expect(src).toContain('startRealCheckout(quote.lines, plan)');
  });
});

describe('图6玩家补货 SKU 货物与图8传送带可见滚动/真实单价 POS（实测驱动）', () => {
  it('checkoutBelt 累计每件真实价格到 scannedValue，过扫描点单调累加，全部扫描后走原下带契约', async () => {
    const belt = await import('../../../src/core/scene/supermarket/checkoutBelt') as unknown as {
      CHECKOUT_BELT_SCAN_PROGRESS: number;
      createCheckoutBeltState(): { scannedValue?: number; [k: string]: unknown };
      startCheckoutBelt(items: Array<{ key: string; skuId: string; icon: string; artwork: string; price?: number }>): { items: Array<{ key: string; progress: number; scanned: boolean }>; scanned: number; scannedValue: number };
      stepCheckoutBelt(state: ReturnType<typeof belt.startCheckoutBelt>, dtMs: number, active: boolean): ReturnType<typeof belt.startCheckoutBelt>;
    };
    expect(belt.createCheckoutBeltState().scannedValue).toBe(0);
    const specs = [
      { key: 's0', skuId: 'sausage', icon: '🌭', artwork: '<g/>', price: 5 },
      { key: 's1', skuId: 'chicken', icon: '🍗', artwork: '<g/>', price: 8 },
      { key: 's2', skuId: 'fish', icon: '🐟', artwork: '<g/>', price: 7 },
    ];
    let state = belt.startCheckoutBelt(specs);
    expect(state.scannedValue).toBe(0);
    const values: number[] = [];
    let exitedEmpty = false;
    for (let t = 0; t < 12_000; t += 100) {
      const prevVal = state.scannedValue;
      state = belt.stepCheckoutBelt(state, 100, true);
      expect(state.scannedValue).toBeGreaterThanOrEqual(prevVal);
      values.push(state.scannedValue);
      if (state.items.length === 0) { exitedEmpty = true; break; }
    }
    expect(exitedEmpty, '原有「下带后 items 清空」契约保持').toBe(true);
    expect(state.scanned).toBe(3);
    expect(state.scannedValue).toBe(20);
    expect(values).toContain(5);
    expect(values).toContain(13);
    expect(values).toContain(20);
  });

  it('drawPlayerLook 给主角传 session.task.carried 展开的 cargoSkus（不再回退空白牛皮纸箱）', () => {
    const src = readFileSync(new URL('../../../src/scenes/supermarket/supermarket.ts', import.meta.url), 'utf8');
    expect(src).toContain('expandClerkCargoSkus');
    const i = src.indexOf('const drawPlayerLook = ');
    expect(i).toBeGreaterThan(0);
    const block = src.slice(i, src.indexOf('const refreshRecipeSheet', i));
    expect(block).toContain('session.task?.carried');
    expect(block).toContain('expandClerkCargoSkus(');
    expect(block).toContain('cargoSkus');
  });

  it('POS 金额按 scannedValue 显示真实已扫商品价，两个结账入口经 runBeltPreviewThenOpen 先在台面滚动再开弹窗（可见时钟，无裸 setTimeout）', () => {
    const src = readFileSync(new URL('../../../src/scenes/supermarket/supermarket.ts', import.meta.url), 'utf8');
    const paintBlock = src.slice(src.indexOf('const paintCheckoutBelt = '), src.indexOf('const startBeltForOrder = '));
    expect(paintBlock).toContain('beltState.scannedValue');

    expect(src).toContain('const runBeltPreviewThenOpen = ');
    const hIdx = src.indexOf('const runBeltPreviewThenOpen = ');
    const helperBlock = src.slice(hIdx, hIdx + 900);
    expect(helperBlock).toContain('host.visibleClock.scheduleAfter(');
    expect(helperBlock).toContain('motionOn()');
    expect(helperBlock).not.toContain('setTimeout(');

    const sIdx = src.indexOf('const startRealCheckout = ');
    const sBlock = src.slice(sIdx, src.indexOf('const startJob =', sIdx));
    expect(sBlock).toContain('runBeltPreviewThenOpen(');
    expect(sBlock).toContain('price: l.unitPrice');

    const cIdx = src.indexOf('const runCashierCheckout = ');
    const cBlock = src.slice(cIdx, cIdx + 3000);
    expect(cBlock).toContain('runBeltPreviewThenOpen(');
  });
});


describe('底层 SVG <g> 节点构造契约（svgNode 只收 <svg> 根，<g> 必须走 svgGroup）', () => {
  it('ui/dom.ts 导出 svgGroup（createElementNS g + SVG innerHTML + applyProps），supermarket 员工滑车层/滑车节点/传送带商品全部走 svgGroup 不再误用 svgNode(\'<g', () => {
    const domSrc = readFileSync(new URL('../../../src/ui/dom.ts', import.meta.url), 'utf8');
    expect(domSrc).toContain('export function svgGroup(');
    const gi = domSrc.indexOf('export function svgGroup(');
    const gBody = domSrc.slice(gi, gi + 450);
    expect(gBody).toContain("document.createElementNS(SVG_NAMESPACE, 'g')");
    expect(gBody).toContain('group.innerHTML');
    expect(gBody).toContain('applyProps(group');
    expect(gBody).not.toContain('art-missing');

    const src = readFileSync(new URL('../../../src/scenes/supermarket/supermarket.ts', import.meta.url), 'utf8');
    // 场景里绝不能再把 <g 根字符串交给只认 <svg> 根的 svgNode
    expect(/svgNode\(\s*(['"`])<g/.test(src)).toBe(false);
    expect(src).toContain("'data-market-staff-cart-glides': ''");
    expect(src).toContain("'data-staff-cart-glide': g.id.replace");
    expect(src).toContain("'data-belt-item': item.skuId.replace");
    // 三处对应赋值都使用 svgGroup
    for (const key of ['data-market-staff-cart-glides', 'data-staff-cart-glide', 'data-belt-item']) {
      const idx = src.indexOf(`'${key}'`);
      const slice = src.slice(Math.max(0, idx - 90), idx + 120);
      expect(slice, `${key} 附近应由 svgGroup 创建`).toContain('svgGroup(');
    }
  });
});


describe('图8 传送带商品贴带面不悬空几何契约（closeup 实拍悬空 22u 修复）', () => {
  it('paintCheckoutBelt 商品内层 transform 以原画中心 x=24 居中、底边 py≈42 落在皮带顶面锚点，不再用 -44 上移偏置', () => {
    const src = readFileSync(new URL('../../../src/scenes/supermarket/supermarket.ts', import.meta.url), 'utf8');
    const i = src.indexOf("'data-belt-item': item.skuId.replace");
    expect(i).toBeGreaterThan(0);
    const near = src.slice(Math.max(0, i - 200), i + 120);
    expect(near).toContain('translate(-12.48 -21.84) scale(0.52)');
    expect(near).not.toContain('translate(-24 -44)');
    // 外层锚点 y = CHECKOUT_BELT_ITEM_Y - 4 = -85（皮带 rect y = beltSurfaceY - 5 = -86 顶面 +1），底边 42*0.52 - 21.84 = 0 正好贴 -85
    const transformCall = src.slice(src.indexOf('for (const item of beltState.items)'), src.indexOf('if (beltPosAmountEl)'));
    expect(transformCall).toContain('CHECKOUT_BELT_ITEM_Y - 4');
  });
});


describe('抱箱姿势不重复画双货筐契约（worldActorNode handCargoMarkup）', () => {
  it('worldActorNode 胸前补画货筐条件排除 trolley、box 与 hold_box，抱箱只由 propSVG 画一个贴手 SKU 货筐', () => {
    const src = readFileSync(new URL('../../../src/ui/scene/actor/worldActorNode.ts', import.meta.url), 'utf8');
    const i = src.indexOf('const handCargoMarkup = ');
    expect(i).toBeGreaterThan(0);
    const block = src.slice(i, src.indexOf("if (art.seated", i));
    expect(block).toContain("art.prop !== 'trolley'");
    expect(block).toContain("art.prop !== 'box'");
    expect(block).toContain("gesture !== 'hold_box'");
  });

  it('renderSkuCargoCrate 商品按真实 0..48 原画中心底边锚定：水平居中在筐内且上沿显著露出前排挡板（y=-8）以上', async () => {
    const { renderSkuCargoCrate } = await import('../../../src/renderers/fixtures/marketFixtures');
    // egg 原画两个椭圆外接框：x∈[6,41], y∈[9,40]
    const eggBox = { minX: 6, maxX: 41, minY: 9, maxY: 40 };
    for (const skus of [['egg'], ['egg', 'apple', 'milk'], ['egg', 'apple', 'milk', 'bread', 'sausage', 'pork']]) {
      const svg = renderSkuCargoCrate(skus, { scale: 1 });
      const crateW = Math.max(1, Math.min(3, skus.length)) * 26 + 8;
      const items = [...svg.matchAll(/<g data-cargo-sku="([^"]+)" transform="translate\(([-\d.]+) ([-\d.]+)\) scale\(([\d.]+)\)"><g transform="translate\(([-\d.]+) ([-\d.]+)\)">/g)];
      expect(items.length, `每个 SKU 都应有居中内层锚点: ${svg}`).toBe(skus.length);
      for (const m of items) {
        const bottomY = +m[3]!, s = +m[4]!, ix = +m[5]!, iy = +m[6]!;
        const minX = +m[2]! + (eggBox.minX + ix) * s;
        const maxX = +m[2]! + (eggBox.maxX + ix) * s;
        const topY = bottomY + (eggBox.minY + iy) * s;
        const botY = bottomY + (eggBox.maxY + iy) * s;
        const midX = (minX + maxX) / 2;
        expect(Math.abs(midX - +m[2]!), `SKU 商品水平中心应贴近本格槽位中心 ${m[2]} (${minX}..${maxX})`).toBeLessThan(3);
        expect(minX).toBeGreaterThan(-crateW / 2 - 1);
        expect(maxX).toBeLessThan(crateW / 2 + 1);
        // 前排挡板顶 y=-8：商品顶部露出挡板至少 8u，且商品底不沉到筐底 0 以下
        expect(-8 - topY, `商品露在挡板上的可见高度 (${topY}..${botY})`).toBeGreaterThanOrEqual(8);
        expect(botY).toBeLessThanOrEqual(0.5);
      }
    }
  });
});
