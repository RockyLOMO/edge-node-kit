/** 64 号超市视觉回归。只读目录和渲染输出，真实触控由 supermarket.spec.ts 覆盖。 */
import { it } from 'vitest';
import assert from 'node:assert/strict';
import { MARKET_DIVIDER_WALLS, MARKET_ENCLOSURES, MARKET_GATE_OPENINGS, MARKET_PORTAL_POINTS, marketRoomsAt } from '../../../src/core/scene/supermarket/marketLayout';
import { MARKET_LIGHT, marketFaceOrigin } from '../../../src/renderers/supermarket/marketProjection';
import { renderSideSlidingDoorPanels, renderSlidingDoorPanels } from '../../../src/renderers/objects/door';
import { renderOneWayGateSVG } from '../../../src/renderers/fixtures/marketFixtures';
import { MARKET_SKU_SLOTS, MARKET_STATIONS, MARKET_STATION_MAP, type MarketStationId } from '../../../src/core/scene/supermarket/marketCatalog';
import {
  renderMarketSceneSVG, renderMarketSkuGlyph, renderMarketSkuInnerSVG, renderMarketStationArtSVG, marketStationHitRect,
  type MarketStationArtOptions,
} from '../../../src/renderers/supermarket/marketScene';
import { MARKET_AUTO_DOOR_IDS } from '../../../src/core/scene/supermarket/marketDoors';

const view = { camX: 0, camY: 0, viewW: 518, viewH: 360, shelfStocks: {} };

function checkReferences(markup: string, seen: Set<string>): void {
  assert.doesNotMatch(markup, /NaN|undefined|Infinity/);
  const local = new Set<string>();
  for (const [, id] of markup.matchAll(/\sid="([^"]+)"/g)) {
    assert(!seen.has(id), 'duplicate SVG id ' + id);
    local.add(id);
    seen.add(id);
  }
  for (const [, id] of markup.matchAll(/(?:href="#|url\(#)([\w.-]+)/g)) {
    assert(local.has(id), 'missing local SVG reference ' + id);
  }
}

function stableArtwork(markup: string): string {
  return Array.from(markup.matchAll(/\sid="([^"]+)"/g), ([, id]) => id).reduce(
    (art, id, i) => art.replaceAll(`id="${id}"`, `id="shape-${i}"`).replaceAll(`url(#${id})`, `url(#shape-${i})`),
    markup,
  );
}

it('64 每个站点和商品保留唯一可聚焦的外层、目录坐标和深度', () => {
  const shelfStocks = Object.fromEntries(MARKET_SKU_SLOTS.map(({ item }) => [item.id, 10]));
  const svg = renderMarketSceneSVG({ ...view, shelfStocks });
  const groups = [...svg.matchAll(/<g [^>]*data-market-(station|sku)="([^"]+)"[^>]*>/g)];
  const expectedCount = MARKET_STATIONS.length + MARKET_SKU_SLOTS.length;
  assert.equal(groups.length, expectedCount);
  assert.equal(MARKET_STATIONS.length, 36);
  assert.equal(MARKET_SKU_SLOTS.length, 29);
  const tags = new Map(groups.map(([tag, kind, id]) => [kind + '/' + id, tag] as const));
  assert.equal(tags.size, expectedCount);
  function check(key: string, x: number, y: number, depth: number): string {
    const tag = tags.get(key);
    assert(tag, key);
    assert(tag.includes(`transform="translate(${x} ${y})"`), key);
    assert(tag.includes(`data-sort-y="${depth}"`), key);
    for (const attr of ['tabindex=', 'role="button"', 'data-word-en=', 'data-word-zh=', 'aria-label=']) {
      assert(tag.includes(attr), key + ' ' + attr);
    }
    return tag;
  }
  for (const s of MARKET_STATIONS) {
    const tag = check('station/' + s.id, s.x, s.y, s.y);
    const enclosed = Boolean(marketRoomsAt(s));
    assert(tag.includes(enclosed ? 'tabindex="-1"' : 'tabindex="0"'), s.id);
    assert.equal(tag.includes('aria-hidden="true"'), enclosed, s.id);
    const children = svg.slice(svg.indexOf(tag) + tag.length, svg.indexOf(tag) + tag.length + 400);
    const hit = marketStationHitRect(s);
    assert(children.includes(
      `<rect data-market-station-hit="" x="${hit.x}" y="${hit.y}" width="${hit.width}" height="${hit.height}" fill="transparent"`), s.id);
    assert.match(renderMarketStationArtSVG(s.id, {}), s.id.startsWith('restroom_toilet_') ? /data-asset-id="fixture_bath_toilet"/ : /data-asset-id="market\.fixture\./);
  }
  for (const s of MARKET_SKU_SLOTS) {
    const parent = MARKET_STATION_MAP.get(s.stationId);
    assert(parent);
    const tag = check('sku/' + s.item.id, s.x, s.y, parent.y);
    assert(tag.includes(`data-station="${s.stationId}"`));
    assert(tag.includes('data-stock="10"'));
    assert(tag.includes('tabindex="0"'));
  }
  assert.match(tags.get('sku/flour') ?? '', /data-market-sku="flour" data-station="shelf_grocery"/);
  const layers = ['data-layer="backdrop"', 'data-layer="ground-fx"', 'data-layer="y-sorted"', 'data-layer="foreground"', 'tw-night-indoor', 'data-layer="fx"'];
  let last = -1;
  for (const layer of layers) {
    const pos = svg.indexOf(layer);
    assert(pos > last, layer);
    last = pos;
  }
});

it('64/66 货架与菜单共用 29 种矢量商品，库存和任务高亮独立，局部替换不串用 ID', () => {
  const seen = new Set<string>();
  checkReferences(renderMarketSceneSVG(view), seen);
  checkReferences(renderMarketSceneSVG(view), seen);
  for (const s of MARKET_SKU_SLOTS) {
    const { id, icon, price } = s.item;
    const glyph = renderMarketSkuGlyph(id, icon);
    assert(glyph.includes(`data-asset-id="market.sku.${id}"`));
    assert(!glyph.includes(icon), id);
    for (const stock of [0, 1, 2, 5, 12]) {
      for (const highlight of [true, false]) {
        const art = renderMarketSkuInnerSVG(s, stock, highlight);
        checkReferences(art, seen);
        assert(!art.includes(icon), id);
        assert(art.includes('width="40" height="36"'), id);
        assert(art.includes(`★${price}</text>`), id);
        assert(art.includes(`×${stock}</text>`), id);
        assert.equal(art.includes('stroke-dasharray="5 2"'), highlight, id);
        assert.equal(art.includes('stroke-dasharray="4 4"'), stock === 0, id);
        assert.doesNotMatch(art, /<filter\b|filter[=:]/, id);
        assert.equal(art.includes('opacity="0.23"'), stock === 0, id);
        assert.equal(art.includes('#bd3538'), stock <= 1, id);
        assert.equal([...art.matchAll(/data-market-stock-copy=/g)].length, Math.min(10, stock), id);
        assert.equal(art.includes('data-market-stock-ghost'), stock === 0, id);
        const bakery = s.stationId === 'shelf_grocery';
        const produce = s.stationId === 'stand_produce';
        const floor = produce ? 6 : 5;
        const frontScale = produce ? .48 : bakery ? .77 : .55;
        const backScale = produce ? .50 : bakery ? .83 : .65;
        if (stock > 0) assert(art.includes(`translate(0 ${floor}) scale(${frontScale})`), id);
        if (stock > 1) assert(art.includes(`translate(-3 ${floor - 2}) scale(${backScale})`), id);
        if (stock > 2) assert(art.includes(`translate(3 ${floor - 2}) scale(${backScale})`), id);
      }
    }
  }
});

it('66 面粉袋是独立 SVG，未付款购物清单标记与员工高亮各走各的状态', () => {
  const grocery = MARKET_STATION_MAP.get('shelf_grocery');
  assert(grocery);
  const slots = MARKET_SKU_SLOTS.filter(slot => slot.stationId === grocery.id).sort((a, b) => a.x - b.x);
  assert.deepEqual(slots.map(slot => [slot.item.id, slot.x - grocery.x, slot.y - grocery.y]), [
    ['bread', -84, -44],
    ['rice', -28, -44],
    ['noodles', 28, -44],
    ['flour', 84, -44],
  ]);
  assert.equal(grocery.w, 248);
  const shelf = renderMarketStationArtSVG(grocery.id, {});
  assert.deepEqual([...shelf.matchAll(/transform="translate\(([-\d]+) ([-\d]+)\)" data-market-grocery-bin/g)]
    .map(([, x, y]) => [Number(x), Number(y)]), slots.map(slot => [slot.x - grocery.x, slot.y - grocery.y]));
  const flour = MARKET_SKU_SLOTS.find(slot => slot.item.id === 'flour');
  assert(flour);
  assert.equal(flour.stationId, 'shelf_grocery');
  assert.equal(flour.item.price, 3);
  const waiting = renderMarketSkuInnerSVG(flour, 10, false, 1);
  assert(waiting.includes('data-market-recipe-marker'));
  assert(waiting.includes('>Flour</text>'));
  assert(!waiting.includes('stroke-dasharray'));
  const inCart = renderMarketSkuInnerSVG(flour, 9, true);
  assert(!inCart.includes('data-market-recipe-marker'));
  assert(inCart.includes('stroke-dasharray'));
});

it('超市门户开关共用墙根深度，门体和墙段都在公共世界层', () => {
  for (const [id, portal] of [
    ['entrance_door', MARKET_PORTAL_POINTS.entrance],
    ['exit_door', MARKET_PORTAL_POINTS.exit],
  ] as const) {
    const art = (open: boolean) => renderMarketSceneSVG({ ...view, doorOpenId: open ? id : null });
    const tag = (svg: string) => svg.match(new RegExp(`<g [^>]*data-market-station="${id}"[^>]*>`))?.[0] ?? '';
    const closed = art(false);
    assert.equal(tag(closed), tag(art(true)));
    assert.match(tag(closed), new RegExp(`data-sort-y="${portal.wall.y}"`));
    assert.match(tag(closed), new RegExp(`data-market-portal-face="" data-ground-x="${portal.wall.x}" data-ground-y="${portal.wall.y}"`));
    assert(closed.indexOf('data-layer="y-sorted"') < closed.indexOf(tag(closed)));
    assert(closed.indexOf(tag(closed)) < closed.indexOf('data-layer="foreground"'));
    assert.match(renderMarketStationArtSVG(id, { doorOpenId: id }), /data-asset-id="market\.fixture\.door" data-open="true"/);
    assert(portal.approach.y > portal.wall.y);
  }
  const svg = renderMarketSceneSVG(view);
  const sections = [...svg.matchAll(/data-market-divider="[^"]+"[^>]*data-sort-y="([\d.]+)"[^>]*data-ground-y="([\d.]+)"/g)];
  assert.equal(sections.length, MARKET_DIVIDER_WALLS.reduce((sum, wall) => sum + Math.ceil(wall.height / 45), 0));
  for (const [, depth, ground] of sections) {
    assert.equal(depth, ground);
  }
});

it('64 未知商品即使与对象原型属性同名也使用备用图标', () => {
  for (const id of ['unlisted', 'constructor', 'toString', '__proto__']) {
    const glyph = renderMarketSkuGlyph(id, '🛍️');
    assert(glyph.includes('🛍️'), id);
    checkReferences(glyph, new Set());
  }
});

it('64 设施状态响应开关、占用、工单和使用反馈，复位后恢复原图', () => {
  const cases: [MarketStationId, MarketStationArtOptions][] = [
    ['entrance_door', { doorOpenId: 'entrance_door' }], ['exit_door', { doorOpenId: 'exit_door' }],
    ['one_way_gate', { oneWayGateOpen: true }], ['locker_bank', { lockerOccupiedCount: 2 }],
    ['checkout_counter', { scannerActive: true }],
    ['pickup_counter', { pickupCount: 3 }], ['dining_table', { diningFoodIcon: '🍎' }],
    ['water_dispenser', { waterPouring: true }], ['restroom_toilet_m1', { restroomActive: 'toilet' }],
    ['restroom_sink_women', { restroomActive: 'sink' }], ['restroom_dryer_men', { restroomActive: 'dryer' }],
  ];
  for (const station of MARKET_STATIONS.filter(s => s.hasDoor)) {
    cases.push([station.id, { openStationIds: new Set([station.id]) }]);
    const rows = new Set(MARKET_SKU_SLOTS.filter(s => s.stationId === station.id).map(s => s.y - station.y));
    assert.equal(rows.size, 2);
    const art = renderMarketStationArtSVG(station.id, {});
    for (const row of rows) {
      const lipY = Math.min(-13, row + 13);
      assert.match(art, new RegExp(`d="M-?\\d+(?:\\.\\d+)? ${lipY}H-?\\d+(?:\\.\\d+)?v4H`), station.id);
    }
    assert.equal([...art.matchAll(/data-chiller-glass="" clip-path=/g)].length, 2);
  }
  assert.equal(cases.length, 11 + MARKET_STATIONS.filter(s => s.hasDoor).length);
  assert.match(renderMarketSceneSVG({ ...view, checkoutGateOpen: true }), /data-market-gate-art="gate_checkout_exit" data-open="true"/);
  assert.doesNotMatch(renderMarketStationArtSVG('checkout_counter', {}), /data-gate-open/);
  for (const [id, options] of cases) {
    const inactive = stableArtwork(renderMarketStationArtSVG(id, {}));
    assert.notEqual(stableArtwork(renderMarketStationArtSVG(id, options)), inactive, id);
    assert.equal(stableArtwork(renderMarketStationArtSVG(id, {})), inactive, id);
  }
});

it('Open low gates reveal the shared floor between the posts', () => {
  for (const id of ['gate_one_way_entry', 'gate_checkout_exit'] as const) {
    const { axis, spanMin, spanMax } = MARKET_GATE_OPENINGS[id];
    const open = renderOneWayGateSVG({ id, axis, gap: spanMax - spanMin, open: true });
    // The shared clip is followed straight by its leaves. An independent floor strip in this
    // actor-sorted layer would remain drawn over the opening when the leaves have slid away.
    assert.match(open, /<\/defs>\s*<g clip-path="url\(#[^)]+\)">\s*<g data-door-leaf=/, id);
    assert.equal([...open.matchAll(/data-market-gate-post=/g)].length, 2);
    assert.match(open, /data-door-open="100"/);
  }
});

it('65 public hall uses pale wood, a continuous north wall, and no floating route labels', () => {
  const svg = renderMarketSceneSVG(view);
  assert.equal(MARKET_LIGHT.shadowOpacity, .18);
  assert.match(svg, /data-market-world="2400x540"/);
  assert.match(svg, /<pattern id="market-warm-wood_[^"]+" width="120" height="24"/);
  assert.match(svg, /fill="#fbe8d3"/);
  assert.match(svg, /data-market-north-light=""/);
  assert.match(svg, /data-market-wall="north"/);
  assert.match(svg, /data-market-dining-rug=""/);
  assert.doesNotMatch(svg, /data-market-zone-focus|WELCOME<|CHECKOUT ↓|IN ONLY ↑/);
  assert.match(svg, /<svg [^>]*viewBox="0\.0 0\.0 518\.0 360\.0"[^>]*>/);
  for (const wall of MARKET_DIVIDER_WALLS) {
    assert(svg.includes(`data-market-divider="${wall.id}"`), wall.id);
  }
  assert.match(svg, /data-market-checkout-rim=""[^>]+data-sort-y="\d+"/);
  assert.equal([...svg.matchAll(/data-market-pendant=""/g)].length, 9);
  checkReferences(svg, new Set());
});

it('65 north-wall rooms remain concealed until reached through their real doorways', () => {
  const svg = renderMarketSceneSVG(view);
  for (const id of ['gate_warehouse', 'gate_restroom_men', 'gate_restroom_women'] as const) {
    const gate = MARKET_GATE_OPENINGS[id];
    const origin = marketFaceOrigin(gate);
    const markup = svg.match(new RegExp(`<g [^>]*data-market-door="${id}"[^>]*>`))?.[0];
    assert(markup, id);
    assert(markup.includes(`data-market-door-axis="${gate.axis}"`));
    assert(markup.includes(`data-ground-x="${origin.x}" data-ground-y="${origin.y}"`));
    assert(markup.includes(`data-sort-y="${origin.y}"`));
    assert(markup.includes(`transform="translate(${origin.x} ${origin.y})"`));
    const side = id === 'gate_restroom_women' ? 'right' : 'left';
    assert.match(svg, new RegExp(`data-door-leaf="${side}"[^>]*>[\\s\\S]*?data-market-door-plate="${id}" data-door-plate-side="${side}"`));
    assert.equal([...svg.matchAll(new RegExp(`data-market-door-plate="${id}"`, 'g'))].length, 1, `${id} 仅左扇一块完整门牌，右扇不重复`);
    assert.doesNotMatch(svg, new RegExp(`data-market-door-plate="${id}" transform="translate\\(`));
  }
  // 结算区上员工通道复用入口低闸结构（无侧推门上悬牌，滑扇仍挂 data-sliding-door）
  const staffLinkMarkup = svg.match(new RegExp(`<g [^>]*data-market-door="gate_staff_link"[^>]*>`))?.[0] ?? '';
  assert(staffLinkMarkup.includes('data-market-door-axis="x"'));
  assert.doesNotMatch(svg, new RegExp(`data-market-door-plate="gate_staff_link"`));
  for (const [room, { x0, y0, x1, y1 }] of Object.entries(MARKET_ENCLOSURES)) {
    assert.match(svg, new RegExp(`data-market-room-backdrop="${room}" visibility="hidden"`));
    assert(svg.includes(`data-market-room-clip="${room}"><rect x="${x0}" y="${y0}" width="${x1 - x0}" height="${y1 - y0}"`));
  }
  for (const id of ['gate_warehouse', 'gate_restroom_men', 'gate_restroom_women']) {
    assert.match(svg, new RegExp(`data-sliding-door="${id}"[^>]*data-door-approach="south"`));
  }
  assert.equal([...svg.matchAll(/data-market-door-return="" display="none"/g)].length, 3);
  const staffOpening = MARKET_GATE_OPENINGS.gate_staff_link;
  assert.match(svg, new RegExp(`data-market-door-front-jamb="gate_staff_link"[^>]*data-sort-y="${staffOpening.spanMax}"`));
  const leafTravel = (markup: string, name: string): number[] => {
    const leaf = markup.match(new RegExp(`<g [^>]*data-door-leaf="${name}"[^>]*>`))?.[0];
    assert(leaf, name);
    const transform = leaf.match(/transform="translate\(([-.\d]+) ([-.\d]+)\)"/);
    assert(transform, name);
    return transform.slice(1).map(Number);
  };
  const staff = renderSideSlidingDoorPanels({ id: 'test', span: 120, thickness: 12, variant: 'staff', openness: .6 });
  assert.deepEqual(leafTravel(staff, 'top'), [0, -36]);
  assert.deepEqual(leafTravel(staff, 'bottom'), [0, 36]);
  const stock = renderSlidingDoorPanels({ id: 'test-stock', width: 120, height: 88, variant: 'warehouse', openness: .6, approach: 'south' });
  assert.deepEqual(leafTravel(stock, 'left'), [-36, 0]);
  assert.deepEqual(leafTravel(stock, 'right'), [36, 0]);

  const sorted = svg.slice(svg.indexOf('data-layer="y-sorted"'), svg.indexOf('data-layer="foreground"'));
  for (const id of MARKET_AUTO_DOOR_IDS) {
    assert.match(sorted, new RegExp(`data-sliding-door="${id}" data-door-open="0"`), id);
  }
});
