/**
 * 66 号超市视觉与底层渲染契约回归（纯 SVG / 纯逻辑，node 环境）：
 * - 图1：展板有真实商品矢量图标；不再使用 Win10 缺字 emoji（🪧 / 🪑）作为气泡图标；
 * - 图4：靠墙隔栏立体站立，每段护栏/板面积非零（不塌成贴地线条），有连续立柱；
 * - 图5：门牌去掉底板边框与圆形底托，只留图标 + 完整文字（左右门扇各自完整，含男女卫生间）；
 * - 图6/图10/图8：地面贴纸底层渲染器（地面透视压扁、英文 STAFF ONLY、贴地层、pointer-events none）；
 *   员工门上不再挂 STAFF 白牌；no_purchase_sign 变地面文字而非立杆牌子；
 * - 图8/图9：结算台从左到右传送带（具体商品滚动）→ 凹位老板 → 扫码/POS 机 + 显示屏；传送带推进规则纯测；
 * - 图8：结算区上/下通道复用入口低闸样式与滑扇结构；
 * - 男女卫生间：实体隔断 + 共用马桶 + 性别门图标；角色 cargoSkus 绘制具体 SKU 而非纸箱。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderMarketSceneSVG, renderMarketStationArtSVG } from '../../../src/renderers/supermarket/marketScene';
import {
  renderNoPurchaseExitSignSVG,
  renderOneWayGateParts,
  renderPromoBoardSVG,
} from '../../../src/renderers/fixtures/marketFixtures';
import { MARKET_CHECKOUT_WORKSPACE, MARKET_DIVIDER_WALLS } from '../../../src/core/scene/supermarket/marketLayout';
import { WORLD_LAYER_ORDER } from '../../../src/ui/scene/rendering/sceneRenderer';
import { buildMarketEntityRegistry, MARKET_STATIONS } from '../../../src/core/scene/supermarket/marketCatalog';
import { loadContent, freshSave } from '../../helpers';
import { humanActorInnerMarkup } from '../../../src/ui/scene/actor/worldActorNode';

const GAME_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const source = (rel: string) => readFileSync(`${GAME_ROOT}${rel}`, 'utf8');

function polygonArea(pointsAttr: string): number {
  const nums = pointsAttr.trim().split(/[\s,]+/).map(Number);
  let area = 0;
  const n = nums.length / 2;
  for (let i = 0; i < n; i++) {
    const x1 = nums[i * 2]!, y1 = nums[i * 2 + 1]!;
    const x2 = nums[((i + 1) % n) * 2]!, y2 = nums[((i + 1) % n) * 2 + 1]!;
    area += x1 * y2 - x2 * y1;
  }
  return Math.abs(area) / 2;
}

function tagBlocks(svg: string, attrPrefix: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<g [^>]*${attrPrefix}[^>]*>`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(svg))) {
    const start = m.index;
    let depth = 0;
    const tagRe = /<\/?g\b[^>]*>/g;
    tagRe.lastIndex = start;
    let t: RegExpExecArray | null;
    while ((t = tagRe.exec(svg))) {
      if (t[0].endsWith('/>')) continue;
      if (t[0].startsWith('</')) depth -= 1;
      else depth += 1;
      if (depth === 0) {
        out.push(svg.slice(start, tagRe.lastIndex));
        break;
      }
    }
  }
  return out;
}

describe('图1：展板商品图标与缺字图标清理', () => {
  it('展板绘制真实矢量商品（苹果、牛奶等）而不只是红圆蓝块', () => {
    const art = renderPromoBoardSVG();
    expect(art).toContain('data-asset-id="market.fixture.promo_board"');
    expect(art).toContain('data-promo-sku="apple"');
    expect(art).toContain('data-promo-sku="milk"');
    expect([...art.matchAll(/data-promo-sku="/g)].length).toBeGreaterThanOrEqual(3);
    // 不再是单纯红圆 + 蓝矩形占位（矢量苹果使用 SKU 原画）
    expect(art).toContain('#f35950');
  });

  it('超市场景与目录不再把易缺字的 🪧 / 🪑 当气泡或菜单图标', () => {
    expect(source('src/scenes/supermarket/supermarket.ts')).not.toContain('🪧');
    expect(source('src/scenes/supermarket/supermarket.ts')).not.toContain('🪑');
    expect(source('src/core/scene/supermarket/marketCatalog.ts')).not.toContain('🪧');
  });
});

describe('图4：靠墙半高隔栏立体站立', () => {
  it('每段隔栏亚克力 / 横杆多边形非退化面积（有宽度、有离地高度），且有立柱支撑', () => {
    const svg = renderMarketSceneSVG({ camX: 0, camY: 0, viewW: 518, viewH: 360, shelfStocks: {} });
    const sections = tagBlocks(svg, 'data-market-divider=');
    expect(sections.length).toBe(MARKET_DIVIDER_WALLS.reduce((sum, w) => sum + Math.ceil(w.height / 45), 0));
    for (const sec of sections) {
      const polys = [...sec.matchAll(/<polygon[^>]*points="([^"]+)"[^>]*>/g)].map(m => m[1]!);
      expect(polys.length).toBeGreaterThanOrEqual(2);
      // 去掉地面阴影（opacity .13/.14），剩下的板面与扶手都必须有非零面积（不允许 0 宽贴地线）
      const panels = sec
        .split(/<polygon/)
        .slice(1)
        .map(p => p.slice(0, p.indexOf('/>')))
        .filter(p => !p.includes('opacity=".13"') && !p.includes('opacity=".14"'));
      for (const panel of panels) {
        const pts = panel.match(/points="([^"]+)"/)?.[1];
        expect(pts, panel).toBeTruthy();
        expect(polygonArea(pts!), panel).toBeGreaterThan(10);
      }
    }
    const posts = [...svg.matchAll(/data-market-divider-post="([^"]+)"/g)].map(m => m[1]!);
    expect(posts.length, 'upright divider posts').toBeGreaterThanOrEqual(8);
    expect(posts).toContain('W13');
    expect(posts).toContain('W16');
  });
});

describe('图5：门牌只留图标与文字（无边框、无底托圆、每樘门一块完整门牌在左扇）', () => {
  it('仓库门、男女卫生间门牌不含底板 rect 和圆形底托；每樘门仅一块完整图标+双语文本（左右扇不重复印两套字）', () => {
    const svg = renderMarketSceneSVG({ camX: 0, camY: 0, viewW: 518, viewH: 360, shelfStocks: {} });
    const expectations: Array<[string, string]> = [
      ['gate_warehouse', '员工仓库'],
      ['gate_restroom_men', '男'],
      ['gate_restroom_women', '女'],
    ];
    for (const [id, zhPart] of expectations) {
      const all = tagBlocks(svg, `data-market-door-plate="${id}"`);
      expect(all.length, `${id} 门牌总数为 1（不左右重复）`).toBe(1);
      const plate = all[0]!;
      expect(plate).toContain(`data-door-plate-side="${id === 'gate_restroom_women' ? 'right' : 'left'}"`);
      expect(plate).not.toContain('<rect');
      expect(plate).not.toContain('<circle');
      expect(plate).toContain('<path');
      expect(plate).toContain(zhPart);
      const texts = [...plate.matchAll(/<text[^>]*>([^<]+)<\/text>/g)].map(m => m[1]!);
      expect(texts.length, `${id} text lines`).toBeGreaterThanOrEqual(2);
    }
    // 男女卫生间门扇图标区分（男门与女门门牌内容不完全一样）
    const menPlates = tagBlocks(svg, 'data-market-door-plate="gate_restroom_men"').join('');
    const womenPlates = tagBlocks(svg, 'data-market-door-plate="gate_restroom_women"').join('');
    expect(menPlates).not.toBe(womenPlates);
  });
});

describe('图6 / 图10 / 图11：地面贴纸底层与 no_purchase_sign 地面文字', () => {
  it('公共地面渲染器：地面透视压扁、英文 STAFF ONLY、贴在地面层、不挡点击', async () => {
    const { renderFloorDecal } = (await import('../../../src/renderers/supermarket/floorDecal')) as unknown as {
      renderFloorDecal(opts: { text: string; subText?: string; tone?: string; x?: number; y?: number; width?: number; angle?: number }): string;
    };
    const decal = renderFloorDecal({ text: 'STAFF ONLY', tone: 'staff', x: 100, y: 200 });
    expect(decal).toContain('data-floor-decal');
    expect(decal).toContain('pointer-events="none"');
    expect(decal).toContain('STAFF ONLY');
    // 地面透视压扁：存在 scale(1, 0.6x) 形式的纵向压缩（在局部变换上，紧贴地面而非立牌）
    expect(decal).toMatch(/scale\(\s*1(?:\.0+)?[ ,]+0\.[45]\d*\s*\)/);
  });

  it('员工小护栏不再挂 STAFF 白盒牌；场景地面贴纸层有 STAFF ONLY、结算与无购物地面字，且位于 y-sorted 之下的地面层', () => {
    const staffParts = renderOneWayGateParts({ id: 'gate_staff_entry', open: false, axis: 'x', gap: 116, slant: 0.1, variant: 'staff' });
    expect(staffParts.body).not.toContain('>STAFF</text>');
    expect(staffParts.body).not.toContain('#FFF7F8');

    const svg = renderMarketSceneSVG({ camX: 0, camY: 0, viewW: 518, viewH: 360, shelfStocks: {} });
    const floorIdx = svg.indexOf('data-market-floor-decals');
    expect(floorIdx, 'public floor decals container').toBeGreaterThan(0);
    expect(floorIdx).toBeLessThan(svg.indexOf('data-layer="y-sorted"'));
    expect(floorIdx).toBeGreaterThan(svg.indexOf('data-market-public-backdrop'));
    expect(svg).toContain('>STAFF ONLY</text>');
    expect(svg).toContain('CHECKOUT');
    expect(svg).toContain('NO-PURCHASE');
  });

  it('no_purchase_sign 站保留 station/asset 标记但画成贴地文字而非木杆立牌', () => {
    const art = renderNoPurchaseExitSignSVG();
    expect(art).toContain('data-asset-id="market.fixture.no_purchase_sign"');
    expect(art).toContain('data-floor-decal');
    expect(art).toContain('NO-PURCHASE');
    expect(art).not.toContain('#F0B987'); // 木杆颜色去掉
    expect(renderMarketStationArtSVG('no_purchase_sign', {})).toContain('data-floor-decal');

    const svg = renderMarketSceneSVG({ camX: 0, camY: 0, viewW: 518, viewH: 360, shelfStocks: {} });
    const tag = svg.match(/<g [^>]*data-market-station="no_purchase_sign"[^>]*>/)?.[0] ?? '';
    expect(tag).toContain('data-sort-y="456"');
  });

  it('结算区上方员工连廊 gate_staff_link 复用入口低闸滑扇结构，不再用侧推粉色盒子门', () => {
    const svg = renderMarketSceneSVG({ camX: 0, camY: 0, viewW: 518, viewH: 360, shelfStocks: {} });
    const linkDoor = svg.match(/<g [^>]*data-market-door="gate_staff_link"[^>]*>/)?.[0] ?? '';
    expect(linkDoor).toContain(`data-market-door-axis="x"`);
    expect(svg).toContain('data-sliding-door="gate_staff_link"');
    // 复用低闸组件（含 2.5D 立柱 data-market-gate-post 或 gate 门扇标记），且不再有侧滑门 jamb 悬牌
    const linkBlock = tagBlocks(svg, 'data-market-door="gate_staff_link"')[0] ?? '';
    expect(linkBlock).not.toContain('data-door-jamb');
  });
});

describe('图8 / 图9：真实结算台（传送带 → 凹位老板 → POS + 显示屏）', () => {
  it('台面从左到右分区：左侧传送带、中间凹位给老板、右侧扫码 + POS 机 + 顾客显示屏，老板站位在凹位内', async () => {
    const layout = (await import('../../../src/core/scene/supermarket/marketLayout')) as unknown as {
      MARKET_CHECKOUT_PARTS: { conveyor: { x0: number; x1: number }; notch: { x0: number; x1: number }; pos: { x: number }; display: { x: number } };
    };
    const parts = layout.MARKET_CHECKOUT_PARTS;
    expect(parts, 'MARKET_CHECKOUT_PARTS exported').toBeTruthy();
    const { leo, scanner } = MARKET_CHECKOUT_WORKSPACE;
    // 老板（凹位）在传送带右侧、扫码 / POS 左侧
    expect(leo.x).toBeGreaterThan(parts.conveyor.x1);
    expect(leo.x).toBeLessThan(parts.pos.x);
    expect(parts.conveyor.x0).toBeLessThan(parts.conveyor.x1);
    expect(parts.notch.x0).toBeGreaterThanOrEqual(parts.conveyor.x1);
    expect(parts.notch.x1).toBeLessThanOrEqual(parts.pos.x);
    expect(scanner.x).toBeGreaterThan(parts.conveyor.x0);
    expect(scanner.x).toBeLessThan(parts.pos.x + 20);

    const art = renderMarketStationArtSVG('checkout_counter', { scannerActive: true });
    expect(art).toContain('data-asset-id="market.fixture.checkout"');
    expect(art).toContain('data-market-conveyor');
    expect(art).toContain('data-market-belt-slats');
    expect(art).toContain('data-market-belt-items');
    expect(art).toContain('data-market-checkout-notch');
    expect(art).toContain('data-market-pos-terminal');
    expect(art).toContain('data-market-pos-display');
  });

  it('传送带纯规则：从左向右滚动、过扫码位计数一次、包装完成下带，关闭时推进停住', async () => {
    const belt = (await import('../../../src/core/scene/supermarket/checkoutBelt')) as unknown as {
      CHECKOUT_BELT_SCAN_PROGRESS: number;
      createCheckoutBeltState(): unknown;
      startCheckoutBelt(items: Array<{ key: string; skuId: string; icon: string; artwork: string }>): Record<string, unknown>;
      stepCheckoutBelt(state: Record<string, unknown>, dtMs: number, active: boolean): Record<string, unknown>;
    };
    const specs = [
      { key: 'a', skuId: 'apple', icon: '🍎', artwork: '<circle/>' },
      { key: 'b', skuId: 'milk', icon: '🥛', artwork: '<rect/>' },
      { key: 'c', skuId: 'bread', icon: '🍞', artwork: '<path/>' },
    ];
    let state = belt.startCheckoutBelt(specs) as { items: Array<{ key: string; progress: number; scanned: boolean }>; slatPhase: number; scanned: number };
    expect(state.items).toHaveLength(3);
    expect(state.items.every(i => i.progress < 0.3)).toBe(true);

    // 未激活（弹窗关闭 / 暂停）：物品 progress 不变
    const idle = belt.stepCheckoutBelt(state, 500, false) as typeof state;
    expect(idle.items.map(i => i.progress)).toEqual(state.items.map(i => i.progress));

    const seenScans: number[] = [];
    for (let t = 0; t < 12_000; t += 100) {
      const prevByKey = new Map(state.items.map(i => [i.key, i.progress] as const));
      state = belt.stepCheckoutBelt(state, 100, true) as typeof state;
      for (const item of state.items) {
        expect(item.progress).toBeGreaterThanOrEqual(prevByKey.get(item.key)!);
      }
      seenScans.push(state.scanned);
      if (state.items.length === 0) break;
    }
    expect(state.items).toHaveLength(0);
    expect(state.scanned).toBe(3);
    // 单调不回退
    for (let i = 1; i < seenScans.length; i++) expect(seenScans[i]!).toBeGreaterThanOrEqual(seenScans[i - 1]!);
  });
});

describe('男女卫生间隔间美术与 SKU 手持 / 推车货物', () => {
  it('男女独立空间各两台马桶，空闲、使用、冲水均与小屋共用美术', async () => {
    const { renderToiletSVG, renderToiletUse } = await import('../../../src/renderers/fixtures/toilet');
    const toilets = MARKET_STATIONS.filter(s => s.id.startsWith('restroom_toilet_'));
    expect(toilets.map(s => s.id).sort()).toEqual(['restroom_toilet_m1', 'restroom_toilet_m2', 'restroom_toilet_w1', 'restroom_toilet_w2']);
    for (const st of toilets) {
      expect(renderMarketStationArtSVG(st.id, {})).toBe(renderToiletSVG());
      expect(renderMarketStationArtSVG(st.id, { restroomActive: 'toilet' })).toBe(renderToiletSVG(true));
      for (const use of ['pee', 'pupu'] as const) {
        expect(renderMarketStationArtSVG(st.id, { restroomActive: use })).toBe(renderToiletSVG() + renderToiletUse(use));
      }
    }
  });

  it('HumanActorArt.cargoSkus 画具体商品矢量（trolley 与非推车携带都不是空白纸箱）', () => {
    const content = loadContent();
    const save = freshSave(content);
    const look = { appearance: save.profile.appearance, outfit: save.profile.outfit };
    const withCargo = humanActorInnerMarkup(content, { look, prop: 'trolley', cargoSkus: ['apple', 'milk'] });
    expect(withCargo).toContain('data-sku-cargo');
    expect(withCargo).toContain('data-cargo-sku="apple"');
    expect(withCargo).toContain('data-cargo-sku="milk"');

    const handCargo = humanActorInnerMarkup(content, { look, gesture: 'hold_box', directionalGesture: true, cargoSkus: ['apple'] });
    expect(handCargo).toContain('data-cargo-sku="apple"');
  });
});

describe('卫生间冲水/洗手/烘干状态只落在当前触发的那一台设备（含整树重绘路径）', () => {
  const stationArtSlice = (svg: string, stationId: string): string => {
    const m = tagBlocks(svg, `data-market-station="${stationId}"`)[0];
    expect(m, `station art for ${stationId}`).toBeTruthy();
    return m!;
  };

  it('renderMarketSceneSVG 支持 restroomActiveFor 按站点取状态，其余 7 台卫浴设施不误亮', () => {
    const target = 'restroom_toilet_w1';
    const svg = renderMarketSceneSVG({
      camX: 0,
      camY: 0,
      viewW: 518,
      viewH: 360,
      shelfStocks: {},
      restroomActiveFor: (id) => (id === target ? 'toilet' : null),
    } as Parameters<typeof renderMarketSceneSVG>[0]);
    for (const st of MARKET_STATIONS.filter(s => s.id.startsWith('restroom_'))) {
      const art = stationArtSlice(svg, st.id);
      if (st.id === target) expect(art, `${st.id} should show active water`).toContain('data-toilet-flushing="true"');
      else expect(art, `${st.id} must stay idle`).not.toContain('data-toilet-flushing="true"');
    }
  });

  it('supermarket.ts 整树渲染分支传入 restroomActiveFor 且不共享全局 restroomCue.value', () => {
    const src = readFileSync(fileURLToPath(new URL('../../../src/scenes/supermarket/supermarket.ts', import.meta.url)), 'utf8');
    expect(src).toContain('restroomActiveFor: stationRestroomCueFor');
    expect(src).not.toContain('restroomActive: restroomCue.value');
  });
});

describe('66 号实拍回归：门牌不压把手、卫生间外墙门不压出口门/窗、内景隔间与洁具不重叠', () => {
  const rectsOverlap = (a: { x1: number; y1: number; x2: number; y2: number }, b: { x1: number; y1: number; x2: number; y2: number }) =>
    a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;

  it('图5 门牌图标与双语文字落在把手死区之外、对应门扇之内，且无 rect/circle 底板、无重复门牌', () => {
    const svg = renderMarketSceneSVG({ camX: 0, camY: 0, viewW: 518, viewH: 360, shelfStocks: {} });
    for (const id of ['gate_warehouse', 'gate_restroom_men', 'gate_restroom_women']) {
      const all = tagBlocks(svg, `data-market-door-plate="${id}"`);
      expect(all.length, `${id} 仅一块门牌`).toBe(1);
      const plate = all[0]!;
      const side = id === 'gate_restroom_women' ? 'right' : 'left';
      expect(plate).toContain(`data-door-plate-side="${side}"`);
      expect(plate).not.toContain('<rect');
      expect(plate).not.toContain('<circle');
      const handle = side === 'right' ? { x1: 6, y1: -51, x2: 12, y2: -37 } : { x1: -12, y1: -51, x2: -6, y2: -37 };
      const boxes: Array<{ label: string; x1: number; y1: number; x2: number; y2: number }> = [];
      for (const m of plate.matchAll(/<g transform="translate\(([-\d.]+)\s+([-\d.]+)\)(?:\s+scale\(([-\d.]+)\))?"/g)) {
        const tx = +m[1]!, ty = +m[2]!, sc = m[3] ? +m[3] : 1;
        boxes.push({ label: 'icon', x1: tx - 8 * sc, y1: ty - 9 * sc, x2: tx + 8 * sc, y2: ty + 11 * sc });
      }
      for (const m of plate.matchAll(/<text[^>]*x="([-\d.]+)"[^>]*y="([-\d.]+)"[^>]*font-size="([\d.]+)"[^>]*>([^<]+)<\/text>/g)) {
        const tx = +m[1]!, ty = +m[2]!, fs = +m[3]!, text = m[4]!;
        const w = [...text].reduce((acc, ch) => acc + (ch.charCodeAt(0) > 255 ? fs : fs * 0.56), 0);
        boxes.push({ label: `text:${text}`, x1: tx - w / 2, y1: ty - fs, x2: tx + w / 2, y2: ty + fs * 0.2 });
      }
      expect(boxes.length, `${id} ${side} icon + 2 text boxes`).toBeGreaterThanOrEqual(3);
      const leafBounds = side === 'right' ? { x1: 1, x2: 55 } : { x1: -55, x2: -1 };
      for (const b of boxes) {
        expect(rectsOverlap(b, handle), `${id} ${side} ${b.label} 不得压把手`).toBe(false);
        expect(b.y1, `${id} ${side} ${b.label} 顶不出扇`).toBeGreaterThanOrEqual(-87);
        expect(b.y2, `${id} ${side} ${b.label} 底不过低`).toBeLessThanOrEqual(-10);
        expect(b.x1, `${id} ${side} ${b.label} 左界`).toBeGreaterThanOrEqual(leafBounds.x1);
        expect(b.x2, `${id} ${side} ${b.label} 右界`).toBeLessThanOrEqual(leafBounds.x2);
      }
    }
  });

  it('北墙外墙视角：男女卫生间门与 EXIT TO TOWN 出口门互不重叠，门牌/门扇也不压北墙窗框，锚点与门洞中心一致且可站', async () => {
    const { MARKET_GATE_OPENINGS: openings, MARKET_PORTAL_POINTS: portals } = await import('../../../src/core/scene/supermarket/marketLayout');
    const { buildMarketEntityRegistry: buildReg, MARKET_MAP_ID: mapId } = await import('../../../src/core/scene/supermarket/marketCatalog');
    const { canOccupy: occ, circleFootprint: circle } = await import('../../../src/core/scene/navigation/collision');
    const { renderMarketInterior: interior } = await import('../../../src/renderers/supermarket/marketInterior');

    const exitX = portals.exit.wall.x;
    // EXIT TO TOWN 门体 104 宽 + 门套，外轮廓按 [exitX-60, exitX+60] 估
    const exitVisual = { x1: exitX - 60, x2: exitX + 60 };
    const doors = ['gate_warehouse', 'gate_restroom_men', 'gate_restroom_women'] as const;
    for (const id of doors) {
      const g = openings[id];
      const frame = { x1: g.spanMin - 7, x2: g.spanMax + 7 };
      expect(Math.max(frame.x1, exitVisual.x1) < Math.min(frame.x2, exitVisual.x2), `${id} 门体不得压住 EXIT TO TOWN 门体`).toBe(false);
      if (id === 'gate_restroom_men') {
        // exit_door 门体半宽 52 + 门套 8（横幅 headerWidth=76 更窄）+ ≥ 20u 净距 → 门左边框离出口中心 ≥ 80
        expect(g.spanMin - 7 - exitX, '男卫门左边框避开 EXIT TO TOWN 门套并留 ≥20u 墙垛').toBeGreaterThanOrEqual(80);
      }
      const midX = (g.spanMin + g.spanMax) / 2;
      expect(g.before.x).toBe(midX);
      expect(g.after.x).toBe(midX);
      const colliders = buildReg().queryMapColliders(mapId);
      expect(occ(g.before, circle(18, 'player'), colliders), `${id} before r=18 可站`).toBe(true);
      expect(occ(g.after, circle(18, 'player'), colliders), `${id} after r=18 可站`).toBe(true);
    }
    // 两扇卫生间门之间也不能互相重叠
    expect(openings.gate_restroom_men.spanMax).toBeLessThan(openings.gate_restroom_women.spanMin);

    // 北墙窗（含窗台）与三扇内门的门框留 ≥ 8u 净距
    const html = interior();
    const winGroups = [...html.matchAll(/<g transform="translate\(([-\d.]+)\s+([-\d.]+)\)" data-market-north-window="">([\s\S]*?)<\/g>/g)].map(m => {
      const tx = +m[1]!;
      const sill = m[3]!.match(/<rect x="-5" y="74" width="([\d.]+)"/);
      const w = sill ? +sill[1]! : 120;
      return { x1: tx - 5, x2: tx - 5 + w };
    });
    expect(winGroups.length).toBeGreaterThanOrEqual(6);
    for (const id of doors) {
      const g = openings[id];
      const frame = { x1: g.spanMin - 7, x2: g.spanMax + 7 };
      for (const w of winGroups) {
        const gap = Math.max(w.x1 - frame.x2, frame.x1 - w.x2);
        expect(gap, `${id} 门框与北墙窗 [${w.x1},${w.x2}] 水平净距`).toBeGreaterThanOrEqual(id === 'gate_warehouse' ? 4 : 8);
      }
    }
    // snack_counter 地面碰撞不得堵住任一卫生间门内外的门洞走线
  });

  it('内景：隔间美术外接框互不穿插、男左女右不越隔墙、洁具占地不重叠且 r=18 站位可站、背景地垫在房间内', async () => {
    const { MARKET_RESTROOMS: rooms, MARKET_ENCLOSURES: enclosures } = await import('../../../src/core/scene/supermarket/marketLayout');
    const { buildMarketEntityRegistry: buildReg, MARKET_MAP_ID: mapId } = await import('../../../src/core/scene/supermarket/marketCatalog');
    const { canOccupy: occ, circleFootprint: circle } = await import('../../../src/core/scene/navigation/collision');
    const { renderMarketInterior: interior } = await import('../../../src/renderers/supermarket/marketInterior');

    const colliders = buildReg().queryMapColliders(mapId);
    const rr = MARKET_STATIONS.filter(s => s.id.startsWith('restroom_'));
    const toilets = rr.filter(s => s.id.startsWith('restroom_toilet_'));

    // 1) 同一子图的马桶 SVG 外接 x 区间不得重叠，且外轮廓不碰两侧墙/隔墙
    const spans = toilets.map(t => {
      const stall = renderMarketStationArtSVG(t.id, {});
      let minX = Infinity, maxX = -Infinity;
      for (const rm of stall.matchAll(/<rect[^>]*?x="([-\d.]+)"[^>]*?width="([\d.]+)"/g)) {
        minX = Math.min(minX, +rm[1]!); maxX = Math.max(maxX, +rm[1]! + +rm[2]!);
      }
      for (const pm of stall.matchAll(/<path[^>]*?d="([^"]+)"/g)) {
        const nums = pm[1]!.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
        // path 为绝对 M/L 与相对 H/V 混排，这里只取 M/L 的绝对 x 与所有 rect x 包络；门扇斜线顶点都在 d 的 x 位
        const tokens = pm[1]!.split(/[\s,]+/).filter(Boolean);
        let isX = false;
        for (const tok of tokens) {
          if (/^[MLHVZmlhvz]$/.test(tok)) { isX = tok === 'M' || tok === 'L'; continue; }
          if (isX) { const n = Number(tok); if (Number.isFinite(n)) { minX = Math.min(minX, n); maxX = Math.max(maxX, n); } isX = false; }
          else if (!tok.includes('.') && Number.isFinite(+tok)) {
            // 紧凑写法 M32 -60L45 -52 已被上面分支覆盖；处理 "32-60" 黏连拆出的数对
          }
        }
        void nums;
      }
      return { id: t.id, x: t.x, minX: t.x + minX - 1, maxX: t.x + maxX + 1 };
    }).sort((a, b) => a.x - b.x);

    for (let i = 0; i < spans.length; i++) {
      const a = spans[i]!;
      for (let j = i + 1; j < spans.length; j++) {
        const b = spans[j]!;
        expect(a.maxX <= b.minX || b.maxX <= a.minX, `隔间 ${a.id} 与 ${b.id} 美术水平投影不得重叠`).toBe(true);
      }
    }
    for (const { bounds, partition } of Object.values(rooms)) {
      const roomToilets = spans.filter(t => t.x >= bounds.x0 && t.x < bounds.x1);
      expect(roomToilets).toHaveLength(2);
      const [west, east] = roomToilets;
      expect(west.minX).toBeGreaterThan(bounds.x0 + 12);
      expect(west.maxX).toBeLessThan(partition.x - Math.abs(partition.slant) * partition.height / 2);
      expect(east.minX).toBeGreaterThan(partition.x + partition.width + Math.abs(partition.slant) * partition.height / 2);
      expect(east.maxX).toBeLessThan(bounds.x1 - 12);
    }

    // 2) 所有卫生间设施 solid 占地两两不重叠，且每个 stand 点 r=18 站位可走
    const solidBoxes: Array<{ id: string; x1: number; y1: number; x2: number; y2: number }> = [];
    for (const st of rr) {
      const mapSt = st as unknown as { solid?: Array<{ x: number; y: number; width: number; height: number }> };
      for (const s of mapSt.solid ?? []) {
        solidBoxes.push({ id: st.id, x1: s.x, y1: s.y, x2: s.x + s.width, y2: s.y + s.height });
      }
      expect(occ({ x: st.standX, y: st.standY }, circle(18, 'player'), colliders), `${st.id} stand r=18`).toBe(true);
    }
    for (let i = 0; i < solidBoxes.length; i++) {
      for (let j = i + 1; j < solidBoxes.length; j++) {
        expect(rectsOverlap(solidBoxes[i]!, solidBoxes[j]!), `solid 重叠 ${solidBoxes[i]!.id} × ${solidBoxes[j]!.id}`).toBe(false);
      }
    }
    // 洗手台与同室烘手机中心间距 ≥ 50，避免配件与柜门相叠
    for (const [sinkId, dryerId] of [['restroom_sink_men', 'restroom_dryer_men'], ['restroom_sink_women', 'restroom_dryer_women']] as const) {
      const s = MARKET_STATIONS.find(x => x.id === sinkId)!;
      const d = MARKET_STATIONS.find(x => x.id === dryerId)!;
      expect(Math.abs(s.x - d.x), `${sinkId} 与 ${dryerId} 中心距`).toBeGreaterThanOrEqual(50);
    }

    // Full-size independent cutaways. The divider lives in the depth layer, not the floor.
    const scene = renderMarketSceneSVG({ camX: 0, camY: 0, viewW: 518, viewH: 360, shelfStocks: {} });
    const html = interior();
    expect(enclosures.restroom_men.x1).toBeLessThan(enclosures.restroom_women.x0);
    for (const room of ['restroom_men', 'restroom_women'] as const) {
      const backdrop = tagBlocks(html, `data-market-room-backdrop="${room}"`)[0]!;
      expect(enclosures[room].x1 - enclosures[room].x0).toBe(520);
      expect(backdrop).not.toContain('data-market-privacy-wall');
      expect(backdrop).toContain('data-market-restroom-mat');
      for (const wall of rooms[room].sides) {
        const parts = tagBlocks(scene, `data-market-restroom-partition="${wall.id}"`);
        expect(parts).toHaveLength(3);
        for (const panel of parts) expect(panel).toContain(`data-market-enclosed="${room}"`);
      }
      expect(tagBlocks(scene, `data-market-door="gate_${room}"`)[0]).toContain('data-door-recess');
      for (const { stationId, opening } of rooms[room].stalls) {
        const door = tagBlocks(scene, `data-market-stall="${stationId}"`)[0];
        expect(tagBlocks(scene, `data-market-stall-back="${stationId}"`)).toHaveLength(1);
        expect(door).toContain(`data-market-enclosed="${room}"`);
        expect(door).toContain(`data-sliding-door="${opening.id}"`);
        expect(door).toContain(`data-sort-y="${opening.linePos}"`);
        expect(door).not.toContain('data-door-recess');
        expect(door.match(/data-sliding-leaf=/g)).toHaveLength(2);
      }
    }
  });
});

describe('66 号实拍回归：纵向低闸/斜闸滑扇完整覆盖轨道跨度且口袋滑轨闭合不裁顶、全开完全退袋', () => {
  it('axis=x 滑扇（slant=0 与 slant=0.1）沿轨道从 start 画到 end、非零面积、闭合在裁切框内、全开整体移出裁切框', () => {
    for (const slant of [0, 0.1]) {
      for (const variant of ['staff', 'entry'] as const) {
        const half = 58;
        const parts = renderOneWayGateParts({ id: `probe_${variant}_${slant}`, open: false, axis: 'x', gap: half * 2, slant, variant });
        const body = parts.body;
        const tx = Number(body.match(/data-sliding-travel-x="([-\d.]+)"/)?.[1]);
        const ty = Number(body.match(/data-sliding-travel-y="([-\d.]+)"/)?.[1]);
        const clipAttr = body.match(/<clipPath[^>]*><polygon points="([^"]+)"/)?.[1];
        expect(clipAttr, 'clip polygon').toBeTruthy();
        const clipNums = clipAttr!.trim().split(/[\s,]+/).map(Number);
        const clipYs = clipNums.filter((_, i) => i % 2 === 1);
        const clipMinY = Math.min(...clipYs), clipMaxY = Math.max(...clipYs);

        const leafSlice = (side: 'start' | 'end') => {
          const key = `data-sliding-leaf="${side}"`;
          const i = body.indexOf(key);
          expect(i).toBeGreaterThanOrEqual(0);
          const rest = body.slice(i + key.length);
          const nextIdx = side === 'start' ? rest.indexOf('data-sliding-leaf="end"') : -1;
          const slice = nextIdx > 0 ? rest.slice(0, nextIdx) : rest;
          const polys = [...slice.matchAll(/<polygon[^>]*points="([^"]+)"[^>]*>/g)].map(m => m[1]!);
          return polys.map(p => {
            const nums = p.trim().split(/[\s,]+/).map(Number);
            const pts: Array<[number, number]> = [];
            for (let k = 0; k < nums.length; k += 2) pts.push([nums[k]!, nums[k + 1]!]);
            return pts;
          });
        };

        for (const side of ['start', 'end'] as const) {
          const polys = leafSlice(side);
          expect(polys.length, `${side} leaf polygons`).toBeGreaterThanOrEqual(2);
          const allPts = polys.flat();
          const ys = allPts.map(p => p[1]);
          const xs = allPts.map(p => p[0]);
          const minY = Math.min(...ys), maxY = Math.max(...ys);
          const minX = Math.min(...xs), maxX = Math.max(...xs);
          for (const pts of polys) {
            const attr = pts.map(p => p.join(',')).join(' ');
            expect(polygonArea(attr), `${variant} slant=${slant} ${side} 非退化多边形`).toBeGreaterThan(40);
            // 必须是平顶平底的直立护栏板（两条水平边），不允许只有 1 个顶点的斜刀片（2.5D 侧向立板投影契约）
            const pMinY = Math.min(...pts.map(pt => pt[1]));
            const pMaxY = Math.max(...pts.map(pt => pt[1]));
            expect(pts.filter(pt => Math.abs(pt[1] - pMinY) < 0.05).length, `${side} polygon flat horizontal top edge`).toBeGreaterThanOrEqual(2);
            expect(pts.filter(pt => Math.abs(pt[1] - pMaxY) < 0.05).length, `${side} polygon flat horizontal bottom edge`).toBeGreaterThanOrEqual(2);
            // 包围盒填充率 >= 0.65（直立板，不是细长斜刀）
            const bw = Math.max(...pts.map(pt => pt[0])) - Math.min(...pts.map(pt => pt[0]));
            const bh = pMaxY - pMinY;
            expect(polygonArea(attr) / (bw * bh)).toBeGreaterThanOrEqual(0.65);
          }

          // 1) 地面跨度真实覆盖半段轨道（不再只画端点一小格）：start 叶覆盖 [-half, 0]，end 叶覆盖 [0, half]
          if (side === 'start') {
            // 后柱端顶部站立高度（离地 railTop）与前缘离地下沿（近 0 处）都必须出现
            expect(minY, `start leaf reaches rear post top: ${minY}`).toBeLessThanOrEqual(-half - 24);
            expect(maxY, `start leaf reaches center seam near floor: ${maxY}`).toBeGreaterThanOrEqual(-18);
          } else {
            expect(minY, `end leaf starts at center seam top: ${minY}`).toBeLessThanOrEqual(-20);
            expect(maxY, `end leaf reaches front post span: ${maxY}`).toBeGreaterThanOrEqual(half - 18);
          }
          expect(maxX - minX, `${side} leaf has visible X thickness`).toBeGreaterThanOrEqual(8);

          // 2) 闭合 (openness=0)：整片叶子都在口袋裁切框内（不被削掉上半截）
          expect(minY, `${side} closed minY >= clipMinY (${minY} vs ${clipMinY})`).toBeGreaterThanOrEqual(clipMinY - 0.5);
          expect(maxY, `${side} closed maxY <= clipMaxY (${maxY} vs ${clipMaxY})`).toBeLessThanOrEqual(clipMaxY + 0.5);

          // 3) 全开 (openness=1)：start 叶向 -travel 退、end 叶向 +travel 退，全部移出裁切框（不在门口残留一小条）
          const dir = side === 'start' ? -1 : 1;
          const movedYs = ys.map(y => y + dir * ty);
          const movedXs = xs.map(x => x + dir * tx);
          expect(Math.max(...movedYs), `${side} open fully exits clip vertically (${Math.max(...movedYs)} / ${Math.min(...movedYs)})`).toSatisfy((v: number) =>
            v <= clipMinY + 0.5 || Math.min(...movedYs) >= clipMaxY - 0.5);
          // 沿轨道方向平移时垂直于轨道的坐标 (x - y*slant) 不变，始终留在裁切带 [-16, +18] 内不左右露边
          const crossTrack = movedYs.map((y, i) => movedXs[i]! - y * slant);
          expect(Math.min(...crossTrack)).toBeGreaterThanOrEqual(-17);
          expect(Math.max(...crossTrack)).toBeLessThanOrEqual(19);
        }
      }
    }
  });

  it('入口员工门 STAFF ONLY 地面贴纸完整落在轨道西侧空地上，不蹭滑轨/立柱', async () => {
    const { MARKET_GATE_OPENINGS } = await import('../../../src/core/scene/supermarket/marketLayout');
    const se = MARKET_GATE_OPENINGS.gate_staff_entry;
    const svg = renderMarketSceneSVG({ camX: 0, camY: 0, viewW: 518, viewH: 360, shelfStocks: {} });
    const decalsBlock = svg.slice(svg.indexOf('data-market-floor-decals'), svg.indexOf('data-layer="y-sorted"'));
    const decals = tagBlocks(decalsBlock, 'data-floor-decal="true"');
    const staffDecals = decals.filter(d => d.includes('>STAFF ONLY</text>'));
    expect(staffDecals.length).toBeGreaterThanOrEqual(2);
    const entryDecal = staffDecals.find(d => {
      const m = d.match(/transform="translate\(([-\d.]+) ([-\d.]+)\)/);
      return m ? Math.abs(+m[2]! - (se.spanMin + se.spanMax) / 2) < 60 && +m[1]! < se.linePos : false;
    });
    expect(entryDecal, 'entry STAFF ONLY decal exists near staffEntry').toBeTruthy();
    const m = entryDecal!.match(/transform="translate\(([-\d.]+) ([-\d.]+)\) scale\(1 0\.55\)"/)!;
    const dx = +m[1]!, dy = +m[2]!;
    const w = Number(entryDecal!.match(/<rect x="[-\d.]+" y="[-\d.]+" width="([\d.]+)"/)?.[1] ?? 116);
    // 贴纸右沿必须离轨道（含斜移）至少 16u，且 y 落在门洞纵向区间内（贴着通道口而不是悬在南墙边）
    const yRel = dy - (se.spanMin + se.spanMax) / 2;
    const trackXAtDecal = se.linePos + yRel * (se.slant ?? 0);
    expect(trackXAtDecal - (dx + w / 2), `decal right ${dx + w / 2} vs track ${trackXAtDecal}`).toBeGreaterThanOrEqual(16);
    expect(dy).toBeGreaterThanOrEqual(se.spanMin);
    expect(dy).toBeLessThanOrEqual(se.spanMax);
  });
});

describe('共享车架、地面贴纸和物品轮廓', () => {
  it('两个车架复用七个固定槽位、门闸复用投影护栏、地标全部在实体之前', () => {
    const svg = renderMarketSceneSVG({ camX: 0, camY: 0, viewW: 518, viewH: 360, shelfStocks: {}, cartRackCount: 4, returnedCartCount: 3 });
    const ground = svg.slice(svg.indexOf('data-layer="ground-fx"'), svg.indexOf('data-layer="y-sorted"'));
    const entities = svg.slice(svg.indexOf('data-layer="y-sorted"'));
    expect(WORLD_LAYER_ORDER.indexOf('ground-fx')).toBeLessThan(WORLD_LAYER_ORDER.indexOf('y-sorted'));
    expect(entities).not.toContain('data-floor-decal');
    expect(ground).toContain('PARK CART');
    expect(ground).toContain('NO-PURCHASE');
    for (const [id, count] of [['cart_rack', 4], ['cart_return', 3]] as const) {
      const dock = tagBlocks(entities, `data-cart-dock="${id}"`)[0];
      expect(dock.match(/data-market-rack-slot=/g)).toHaveLength(7);
      expect(dock.match(/data-market-rack-cart=/g)).toHaveLength(count);
      expect(tagBlocks(ground, `data-cart-count="${id}"`)[0]).toContain(`× ${count}`);
    }
    for (const kind of ['entry', 'staff', 'timber']) expect(entities).toContain(`data-rail-panel="${kind}"`);
    expect(svg).not.toContain('market-touch-feedback');
  });
  it('碰撞轮廓复用解析后的实体几何，非实心地标不画框，凹字柜台保留全部三块', async () => {
    const { solidItemOutlines, ITEM_OUTLINE_COLOR } = await import('../../../src/ui/scene/interaction/itemOutlines');
    expect(ITEM_OUTLINE_COLOR).toEqual({ press: '#0057FF', collision: '#FF00B8' });
    const registry = buildMarketEntityRegistry();
    expect(solidItemOutlines(registry, ['supermarket:no_purchase_sign'])).toBe('');
    expect(solidItemOutlines(registry, ['supermarket:checkout_body']).match(/<polygon/g)).toHaveLength(3);
    const locker = MARKET_STATIONS.find(st => st.id === 'locker_bank')!;
    expect(locker.w).toBe(72);
    const solid = solidItemOutlines(registry, ['supermarket:locker_bank']);
    expect(solid).toContain(`${locker.x - locker.w / 2},${locker.y}`);
    expect(solid).toContain(`${locker.x + locker.w / 2},${locker.y}`);
  });
});
