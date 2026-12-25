import type { Locator, Page } from '@playwright/test';
import { MARKET_EXTENTS, MARKET_STATION_LAYOUT, type MarketStationId } from '../../../src/core/scene/supermarket/marketLayout';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { MARKET_SKU_SLOT_MAP, MARKET_STATIONS } from '../../../src/core/scene/supermarket/marketCatalog';
import { payWalletExact } from './checkout';
import { SEWING_DRAWER } from '../../../src/core/inventory/shopCatalog';
import { closeAllDialogs, closeCelebrations, dismissNotice, expect, readEconomy, swipeTouch, waitForSceneCameraSettled } from '../helpers';

/** Pan using the same scene gesture as a player. The target is a world coordinate, not a click. */
export async function panMarketTo(page: Page, x: number, y: number): Promise<void> {
  const svg = '.market-2d-svg';
  // 面板（商品 / 老板菜单）开着的时候，场景把拖动当成「点空白处收面板」，镜头不动：和玩家一样先收掉面板再拖
  // （面板的根节点关着时也留在文档里，只看它此刻可不可见）
  const panel = page.locator('[data-object-menu="true"]').first();
  if (await panel.isVisible().catch(() => false)) {
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden({ timeout: scaledTimeout('UI_READY') });
  }
  const moves: unknown[] = [];
  const stalled: Array<{ sx: number; sy: number; from: number[] }> = [];
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const move = await page.locator(svg).evaluate((node: SVGSVGElement, target) => {
      const vb = node.viewBox.baseVal;
      const desiredX = Math.max(0, Math.min(target.width - vb.width, target.x - vb.width / 2));
      const desiredY = Math.max(0, Math.min(target.height - vb.height, target.y - vb.height / 2));
      const transform = node.getScreenCTM();
      if (!transform) throw new Error('Market SVG has no screen transform for a touch swipe');
      const worldDx = vb.x - desiredX;
      const worldDy = vb.y - desiredY;
      const dx = worldDx * transform.a + worldDy * transform.c;
      const dy = worldDx * transform.b + worldDy * transform.d;
      // Leave enough room for the in-game 10 CSS pixel pan deadzone and touch rounding.
      if (Math.hypot(dx, dy) <= 12) return null;
      const bounds = node.getBoundingClientRect();
      const actorSelector = '[data-npc-id],.market-player,[data-entity="player"],[data-entity="pet"]';
      const actorBounds = [...node.querySelectorAll(actorSelector)].map(actor => actor.getBoundingClientRect())
        .filter(rect => rect.width > 0 && rect.height > 0);
      const forbidden = `[data-market-sku],[data-market-station],[data-market-door],[data-market-zone-focus],${actorSelector}`;
      const isGround = (x: number, y: number) => {
        const hit = document.elementFromPoint(x, y);
        return hit && node.contains(hit) && !hit.closest(forbidden);
      };
      // A shorter segment can still make progress through a crowded aisle.
      for (const limit of [.42, .30, .20]) {
        const scale = Math.min(1, bounds.width * limit / Math.max(1, Math.abs(dx)), bounds.height * limit / Math.max(1, Math.abs(dy)));
        for (const fy of [.58, .68, .76, .48, .38, .28, .86]) {
          for (const fx of [.52, .31, .69, .19, .81, .11, .91]) {
            const sx = bounds.x + bounds.width * fx - dx * scale / 2;
            const sy = bounds.y + bounds.height * fy - dy * scale / 2;
            const endX = sx + dx * scale;
            const endY = sy + dy * scale;
            if (sx < bounds.left + 30 || sx > bounds.right - 30 || sy < bounds.top + 36 || sy > bounds.bottom - 36 ||
                endX < bounds.left + 16 || endX > bounds.right - 16 || endY < bounds.top + 16 || endY > bounds.bottom - 16) continue;
            if (target.stalled.some(old => Math.hypot(vb.x - old.from[0], vb.y - old.from[1]) < 1
              && Math.hypot(sx - old.sx, sy - old.sy) < 42)) continue;
            // Chrome can retarget touch off the sampled pixel to a nearby actor.
            // Clear actor rectangles and check the surrounding floor including diagonals.
            if (actorBounds.some(rect => sx > rect.left - 34 && sx < rect.right + 34 &&
                sy > rect.top - 34 && sy < rect.bottom + 34)) continue;
            const footprint = [[0, 0], [25, 0], [-25, 0], [0, 25], [0, -25], [18, 18], [18, -18], [-18, 18], [-18, -18]];
            if (!footprint.every(([cx, cy]) => isGround(sx + cx, sy + cy))) continue;
            return { sx, sy, endX, endY, from: [vb.x, vb.y] };
          }
        }
      }
      throw new Error('No empty market floor was visible for a pan gesture');
    }, { x, y, width: MARKET_EXTENTS.width, height: MARKET_EXTENTS.height, stalled });
    if (!move) return;
    if (process.env.XW65_TRACE_PAN === '1') {
      const trace = await page.evaluateHandle(() => {
        const controller = new AbortController();
        const points: unknown[] = [];
        for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture']) {
          window.addEventListener(type, (event) => {
            const e = event as PointerEvent;
            const el = e.target as Element;
            points.push([type, el.tagName, e.pointerId, e.isPrimary, e.clientX, e.clientY,
              el.closest('[data-market-station]')?.getAttribute('data-market-station')]);
          }, { capture: true, signal: controller.signal });
        }
        return { controller, points, mode: getComputedStyle(document.querySelector('.market-2d-svg')!).touchAction };
      });
      try {
        await swipeTouch(page, { x: move.sx, y: move.sy }, { x: move.endX, y: move.endY });
      } finally {
        const events = await trace.evaluate(({ controller, points, mode }) => {
          controller.abort();
          return { points, mode, openMenu: Boolean(document.querySelector('[data-object-menu="true"] .oam-title-text')) };
        });
        await trace.dispose();
        moves.push({ ...move, ...events });
      }
    } else {
      moves.push(move);
      await swipeTouch(page, { x: move.sx, y: move.sy }, { x: move.endX, y: move.endY });
    }
    await waitForSceneCameraSettled(page, svg, 'viewBox');
    const after = await page.locator(svg).evaluate((node: SVGSVGElement) => [node.viewBox.baseVal.x, node.viewBox.baseVal.y]);
    if (Math.hypot(after[0] - move.from[0], after[1] - move.from[1]) < 1) stalled.push(move);
  }
  throw new Error(`Could not pan to market coordinate ${x},${y}: ${JSON.stringify(moves)}`);
}

/** 按真实设施目录核对场景内全部设施：含封闭房间隐藏设施，比对排序后的完整唯一 ID，并单独检出缺失、多余与重复。 */
export async function expectMarketStations(page: Page): Promise<void> {
  const ids = MARKET_STATIONS.map(station => station.id).sort();
  expect(new Set(ids).size).toBe(ids.length);
  const stations = page.locator('[data-market-station]');
  await expect(stations).toHaveCount(ids.length);
  const actual = await stations.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-market-station')).sort());
  expect(actual).toEqual(ids);
}

export async function focusMarketStation(page: Page, id: MarketStationId, y = 180): Promise<void> {
  await panMarketTo(page, MARKET_STATION_LAYOUT[id].at.x, y);
}

export async function focusMarketSku(page: Page, item: Locator): Promise<void> {
  const point = await item.evaluate((node: SVGGElement) => {
    const position = node.transform.baseVal.getItem(0).matrix;
    return { x: position.e, y: position.f };
  });
  await panMarketTo(page, point.x, point.y >= 328 ? 360 : 180);
}

/** Follow the registered adjacent camera buttons. A zone change never changes the player position. */
export async function goMarketZone(page: Page, destination: 'entrance' | 'market' | 'checkout' | 'dining'): Promise<void> {
  const zones = ['entrance', 'market', 'checkout', 'dining'];
  for (let attempt = 0; attempt <= zones.length; attempt++) {
    const buttons = page.locator('[data-scene-zone-nav="linear"] [data-zone-nav-target]:visible');
    const adjacent = await buttons.evaluateAll(nodes => nodes.map(node => ({
      zone: node.getAttribute('data-zone-nav-target')!,
      direction: node.getAttribute('data-zone-nav-dir'),
    })));
    const current = adjacent.map(({ zone, direction }) => zones.indexOf(zone) + (direction === 'left' ? 1 : -1))[0];
    if (current === zones.indexOf(destination)) return;
    if (current === undefined) throw new Error('Market has no visible adjacent zone navigation');
    const next = zones[current + Math.sign(zones.indexOf(destination) - current)];
    await buttons.filter({ visible: true }).and(page.locator(`[data-zone-nav-target="${next}"]`)).tap();
    await waitForSceneCameraSettled(page, '.market-2d-svg', 'viewBox');
  }
  throw new Error('Market navigation did not reach ' + destination);
}

export async function tapMarketStation(page: Page, station: string): Promise<void> {
  const selector = `[data-market-station="${station}"]`;
  await expect(page.locator(selector)).toBeInViewport();
  const touch = await page.waitForFunction(selector => {
    const fixture = document.querySelector(selector);
    const surface = fixture?.querySelector('[data-market-station-hit]');
    if (!surface) return false;
    const box = surface.getBoundingClientRect();
    for (const [fx, fy] of [[.5,.5],[.78,.3],[.22,.3],[.78,.62],[.22,.62],[.5,.2]]) {
      const x = box.x + box.width * fx;
      const y = box.y + box.height * fy;
      const hit = document.elementFromPoint(x, y);
      if (hit?.closest('[data-market-station]') === fixture) return { x, y };
    }
    return false;
  }, selector, { timeout: scaledTimeout('ACTOR_ARRIVED') });
  const point = await touch.jsonValue();
  if (!point) throw new Error('No directly touchable surface on ' + station);
  await page.touchscreen.tap(point.x, point.y);
}

// 只重试明确被拒绝或落点被路人截走的接近；付款、取货、入职等提交动作绝不放进这里重试。
const MARKET_UNREACH_SELECTOR = '.world-bubble[data-bubble-tag="unreach"]:visible';
const MARKET_REFUSAL_TEXT = '那里过不去，换个位置再试试吧～';
const TAP_PROBE_KEY = '__xwMarketApproachProbe';

async function waitMarketPlayerStill(page: Page): Promise<void> {
  const pos = () => page.locator('.market-player').evaluate((node: SVGGElement) => {
    const m = node.transform.baseVal.getItem(0).matrix;
    return `${m.e.toFixed(1)},${m.f.toFixed(1)}`;
  });
  let prev = await pos();
  await expect.poll(async () => {
    const cur = await pos();
    const still = cur === prev;
    prev = cur;
    return still && (await page.locator('[data-dest-ring="1"]').count()) === 0;
  }, { timeout: scaledTimeout('ACTOR_ARRIVED'), intervals: [150, 200, 250] }).toBe(true);
}

/** 一次真实触摸可能被人流截走，也可能被明确判过不去：只在有确切证据时重试下一次完整点击，不对已成功接近的目标盲点。 */
async function approachMarketTarget(
  page: Page,
  opts: {
    ready: Locator;
    readySelector: string;
    ownerSelector: string;
    kind: 'sku' | 'station';
    id: string;
    acceptedNpc?: string;
    tap: () => Promise<void>;
  },
): Promise<void> {
  const { ready, readySelector, ownerSelector, kind, id, acceptedNpc, tap } = opts;
  if (await ready.isVisible()) return;
  const timeout = scaledTimeout('ACTOR_ARRIVED');

  const trace = await page.evaluateHandle(({ key, k, targetId, npc }) => {
    const controller = new AbortController();
    const state = {
      controller,
      clicks: [] as { expected: boolean; hit: string }[],
      start: document.querySelector<SVGGElement>('[data-entity="player"]')?.getAttribute('transform') ?? null,
    };
    window.addEventListener('click', event => {
      const target = event.target instanceof Element ? event.target : null;
      const sku = target?.closest('[data-market-sku]')?.getAttribute('data-market-sku') ?? null;
      const station = target?.closest('[data-market-station]')?.getAttribute('data-market-station') ?? null;
      const actor = target?.closest('[data-npc-id]')?.getAttribute('data-npc-id') ?? null;
      const expected = k === 'sku' ? sku === targetId : station === targetId || (!!npc && actor === npc);
      state.clicks.push({ expected, hit: sku ?? station ?? actor ?? target?.tagName ?? '' });
    }, { capture: true, signal: controller.signal });
    (window as unknown as Record<string, unknown>)[key] = state;
    return state;
  }, { key: TAP_PROBE_KEY, k: kind, targetId: id, npc: acceptedNpc ?? null });

  const attempts = 5;
  const attemptTimeout = scaledTimeout('ACTOR_ARRIVED', 15_000);
  let lastOutcome = 'not-run';
  let unreachStreak = 0;
  try {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (await ready.isVisible()) return;
      if (attempt > 0 && lastOutcome === 'missed') {
        await page.keyboard.press('Escape');
        await expect(page.locator('[data-object-menu="true"]').first()).toBeHidden({ timeout: scaledTimeout('UI_READY') }).catch(() => undefined);
      }
      if (attempt > 0 && attempt < attempts - 1 && unreachStreak >= 2) {
        unreachStreak = 0;
        if (await stepAsideAtShelf(page, ownerSelector)) await waitMarketPlayerStill(page);
      }
      const since = await page.evaluate(key => {
        const state = (window as unknown as Record<string, { clicks: unknown[] } | undefined>)[key];
        return state ? state.clicks.length : 0;
      }, TAP_PROBE_KEY);
      await tap();
      const handle = await page.waitForFunction(
        ({ key, selector, from, refusal }) => {
          const state = (window as unknown as Record<string, { clicks: { expected: boolean }[] } | undefined>)[key];
          const menu = document.querySelector(selector);
          if (menu && menu.getClientRects().length > 0 && getComputedStyle(menu).visibility !== 'hidden') return 'ready';
          if (state && state.clicks.slice(from).some(c => !c.expected)) return 'missed';
          const notice = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"][aria-label="提示"]'))
            .some(el => el.getClientRects().length > 0 && (el.textContent ?? '').includes(refusal));
          if (notice) return 'notice';
          const bubble = Array.from(document.querySelectorAll<HTMLElement>('.world-bubble[data-bubble-tag="unreach"]'))
            .some(el => el.getClientRects().length > 0);
          return bubble ? 'unreach' : false;
        },
        { key: TAP_PROBE_KEY, selector: readySelector, from: since, refusal: MARKET_REFUSAL_TEXT },
        { timeout: attemptTimeout, polling: 100 },
      ).catch(() => null);
      lastOutcome = handle ? await handle.jsonValue() as string : 'timeout';
      if (handle) await handle.dispose();

      if (lastOutcome === 'ready') {
        await expect(ready).toBeVisible({ timeout: scaledTimeout('UI_READY') });
        return;
      }
      if (lastOutcome === 'notice') {
        await dismissNotice(page, MARKET_REFUSAL_TEXT);
        continue;
      }
      if (lastOutcome === 'unreach') {
        unreachStreak += 1;
        await page.locator(MARKET_UNREACH_SELECTOR).first().waitFor({ state: 'hidden', timeout }).catch(() => undefined);
        if (await ready.isVisible()) {
          await expect(ready).toBeVisible({ timeout: scaledTimeout('UI_READY') });
          return;
        }
        continue;
      }
      unreachStreak = 0;
    }
    const evidence = await trace.evaluate(state => ({
      clicks: state.clicks.slice(-12),
      start: state.start,
      end: document.querySelector<SVGGElement>('[data-entity="player"]')?.getAttribute('transform'),
    }));
    throw new Error(`Could not open ${id} menu after ${attempts} touches (last=${lastOutcome}): ${JSON.stringify(evidence)}`);
  } finally {
    await page.evaluate(key => {
      const holder = (window as unknown as Record<string, { controller: AbortController } | undefined>)[key];
      holder?.controller.abort();
      delete (window as unknown as Record<string, unknown>)[key];
    }, TAP_PROBE_KEY);
    await trace.dispose();
  }
}

export async function openMarketCounterMenu(page: Page): Promise<void> {
  const readySelector = '[data-object-menu="true"][data-target-id="checkout_counter"]';
  const menu = page.locator(readySelector);
  if (await menu.isVisible()) return;
  await approachMarketTarget(page, {
    ready: menu,
    readySelector,
    ownerSelector: '[data-market-station="checkout_counter"]',
    kind: 'station',
    id: 'checkout_counter',
    acceptedNpc: 'leo',
    tap: async () => {
      await focusMarketStation(page, 'checkout_counter', 228);
      await tapMarketStation(page, 'checkout_counter');
    },
  });
}

/** 第一次走完「小屋 → 小镇 → 超市」会弹「获得新贴纸」的庆祝弹窗（43 号 H20），盖着时下面的场景不响应点击；进店后先收掉 */
export async function dismissRouteSticker(page: Page): Promise<void> {
  // 45 号等待审计：保留的固定窗口。只有「第一次走到」才会弹，用例事先不知道这次算不算第一次，
  // 没有「等它出现 / 等它不出现」的可判定条件；400 毫秒是给庆祝弹窗挂上来的宽限，不随机器倍率放大
  await page.waitForTimeout(400);
  await closeCelebrations(page);
}

// Artwork can extend past the real touch rect, and people can walk in front
// of it. Aim a genuine fingertip only after the actual SKU hit area is clear.
export async function waitClearSkuPoint(page: Page, sku: string): Promise<{ x: number; y: number }> {
  return waitClearMarketPoint(page, `[data-market-sku="${sku}"]`, '[data-market-sku-hit]');
}

export async function waitClearMarketPoint(page: Page, owner: string, surface: string): Promise<{ x: number; y: number }> {
  // 自己挡住下一格时等多久都不会让开。只允许一次真实地面点击，移动后重新做完整触控检测。
  for (const mayStepAside of [true, false]) {
    const hit = await page.waitForFunction(({ owner, surface, mayStepAside }) => {
      const node = document.querySelector(owner);
      const target = node?.querySelector(surface);
      if (!target) return false;
      const box = target.getBoundingClientRect();
      // A nearby customer can hide the middle of the product. Probe the edges
      // and diagonals as well, retaining a full fingertip clearance on every side.
      const offsets = (length: number) => {
        const reach = Math.max(0, length / 2 - 14);
        return reach ? [0, -reach / 2, reach / 2, -reach, reach] : [0];
      };
      const xs = offsets(box.width);
      const ys = offsets(box.height);
      for (const oy of ys) for (const ox of xs) {
        const x = box.x + box.width / 2 + ox;
        const y = box.y + box.height / 2 + oy;
        if ([[0, 0], [13, 0], [-13, 0], [0, 13], [0, -13]].every(([dx, dy]) =>
          document.elementFromPoint(x + dx, y + dy)?.closest(owner) === node)) return { x, y };
      }
      if (mayStepAside && document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest('.market-player')) {
        return 'player' as const;
      }
      return false;
    }, { owner, surface, mayStepAside }, { timeout: scaledTimeout('UI_READY'), polling: 120 }).catch(async error => {
      const obstructedBy = await page.locator(owner).locator(surface).evaluate(el => {
        const b = el.getBoundingClientRect();
        const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
        const hit = top?.closest('[data-market-sku],[data-market-station],[data-entity],[data-npc-id],[role="dialog"]');
        return hit?.getAttribute('data-market-sku') ?? hit?.getAttribute('data-market-station') ??
          hit?.getAttribute('data-entity') ?? hit?.getAttribute('data-npc-id') ?? hit?.getAttribute('role') ?? top?.tagName ?? 'offscreen';
      }, undefined, { timeout: 1000 }).catch(() => 'missing');
      throw new Error(`No clear touch surface: ${owner} ${surface}, center=${obstructedBy}`, { cause: error });
    });
    const point = await hit.jsonValue();
    await hit.dispose();
    if (point && point !== 'player') return point;
    if (point !== 'player' || !await stepAsideAtShelf(page, owner)) break;
  }
  throw new Error(`No clear touch surface for ${owner} after stepping aside`);
}

async function stepAsideAtShelf(page: Page, owner: string): Promise<boolean> {
  const origin = await page.locator('.market-player').evaluate((actor: SVGGElement, selector) => {
    const foot = actor.transform.baseVal.getItem(0).matrix;
    const box = document.querySelector(selector)!.getBoundingClientRect();
    const x = new DOMPoint(foot.e, foot.f).matrixTransform(actor.ownerSVGElement!.getScreenCTM()!).x;
    return { x: foot.e, y: foot.f, away: x < box.x + box.width / 2 ? -1 : 1 };
  }, owner);
  // 先沿同一过道横移，货架挡住时再找面前的空地。实际可达性由场景寻路判断。
  for (const dx of [origin.away * 88, -origin.away * 88, 0]) {
    const spot = await clearMarketGround(page, origin.x + dx, origin.y + (dx ? 4 : 82));
    if (!spot) continue;
    await page.touchscreen.tap(spot.x, spot.y);
    await page.waitForFunction(start => {
      const player = document.querySelector<SVGGElement>('.market-player');
      const foot = player?.transform.baseVal.getItem(0).matrix;
      return foot && Math.hypot(foot.e - start.x, foot.f - start.y) > 42;
    }, origin, { timeout: scaledTimeout('ACTOR_ARRIVED') });
    return true;
  }
  return false;
}

/** 真实触摸点上这个 SKU：站位走完以后主角常挡在货格前，等触控面上有没被挡住的那一块再点（菜单才会开） */
export async function tapMarketSku(page: Page, sku: string): Promise<void> {
  const point = await waitClearSkuPoint(page, sku);
  await page.touchscreen.tap(point.x, point.y);
}

export async function openMarketSkuMenu(page: Page, sku: string, { keepCamera = false } = {}) {
  const item = page.locator(`[data-market-sku="${sku}"]`);
  const readySelector = `[data-object-menu="true"][data-target-id="sku:${sku}"]`;
  const menu = page.locator(readySelector);
  await approachMarketTarget(page, {
    ready: menu,
    readySelector,
    ownerSelector: `[data-market-sku="${sku}"]`,
    kind: 'sku',
    id: sku,
    tap: async () => {
      if (!keepCamera) await focusMarketSku(page, item);
      await waitForSceneCameraSettled(page, '.market-2d-svg', 'viewBox');
      await expect(item).toBeInViewport();
      await tapMarketSku(page, sku);
    },
  });
  return { item, menu };
}

export async function takeMarketItems(page: Page, sku: string, qty = 1): Promise<Locator> {
  const { item, menu } = await openMarketSkuMenu(page, sku);
  const add = menu.locator('[data-oam-action="add_cart"]');
  await expect(add).toBeVisible();
  const picker = menu.locator('[data-oam-qty]');
  const initial = Number(await picker.getAttribute('data-oam-qty') ?? '1');
  const adjust = menu.locator(qty >= initial ? '[data-oam-qty-inc="true"]' : '[data-oam-qty-dec="true"]');
  for (let n = 0; n < Math.abs(qty - initial); n++) await adjust.tap();
  if (qty !== initial) await expect(picker).toHaveAttribute('data-oam-qty', String(qty));
  await add.tap();
  return item;
}

export async function buyMarketItems(
  page: Page,
  items: readonly (readonly [sku: string, qty: number])[],
  onCheckoutArrival?: () => Promise<void>,
  onCartFilled?: () => Promise<void>,
  onDrawerOpen?: () => Promise<void>,
) {
  await expect(page.locator('[data-market-scene="v5-2d"]')).toBeVisible();
  await expect(page.locator('[data-market-sku]')).toHaveCount(29);
  await expect(page.locator('.living-shop-tray')).toHaveCount(0);
  await dismissRouteSticker(page);
  const status = page.locator('[data-scene-status-slot="true"]');
  await expect(status).toContainText(/Customer · Entrance|入口未借车/);
  const before = await readEconomy(page);
  await tapMarketStation(page, 'cart_rack');
  // 47 号 `3.1：车架只有一个可执行动作（借车），走到位之后直接执行，不再弹只有一项的菜单
  await expect(status).toContainText(/Cart \(0\)|购物车\(0\)/);

  const cartCount = (n: number) => new RegExp(`(?:Cart |购物车)\\(${n}\\)`);
  const stockChanged = page.getByText('货架上的商品数量变了，请重新选择。', { exact: true }).first();
  let count = 0;
  let total = 0;
  for (const [sku, qty] of items) {
    const slot = MARKET_SKU_SLOT_MAP.get(sku);
    const material = SEWING_DRAWER.items.find(row=>row.id===sku);
    if (material) {
      await focusMarketStation(page,SEWING_DRAWER.station,360);
      await waitForSceneCameraSettled(page,'.market-2d-svg','viewBox');
      const point=await waitClearMarketPoint(page,`[data-market-station="${SEWING_DRAWER.station}"]`,'[data-market-sewing-handle]');
      await page.touchscreen.tap(point.x,point.y);
      const tile=page.locator(`[data-market-material="${sku}"]`);
      await expect(tile).toBeVisible({timeout:scaledTimeout('ACTOR_ARRIVED')});
      await onDrawerOpen?.();
      for (let i=0;i<qty;i++) await tile.tap();
      await closeAllDialogs(page);
      total+=material.price*qty;
    } else {
      if (!slot) throw new Error(`Unknown market product ${sku}`);
      total += slot.item.price * qty;
      await takeMarketItems(page, sku, qty);
      // NPC restocking invalidates an open offer. Re-select only after an explicit refusal
      // and an unchanged cart. Never repeat an ambiguous or successful transfer.
      const added = status.filter({ hasText: cartCount(count + qty) });
      await expect(added.or(stockChanged).first()).toBeVisible();
      if (await stockChanged.isVisible()) {
        await expect(status).toContainText(cartCount(count));
        await expect(stockChanged).toBeHidden();
        await takeMarketItems(page, sku, qty);
      }
    }
    count += qty;
    await expect(status).toContainText(cartCount(count));
  }
  await onCartFilled?.();

  // Use the registered zone navigation for inter-aisle camera travel, as a
  // player would. Aim the remaining short swipe at the actual exit fixture.
  await goMarketZone(page, 'checkout');
  await focusMarketStation(page, 'exit_door');
  await tapMarketStation(page, 'exit_door');
  const blocked = page.locator('.world-bubble[data-bubble-tag="gate"]');
  await expect(blocked).toBeVisible();
  await expect(blocked).toContainText('Please pay at the checkout first.');
  await expect(page).toHaveURL(/#\/supermarket$/);
  expect((await readEconomy(page)).coins).toBe(before.coins);

  await openMarketCounterMenu(page);
  const pay = page.locator('[data-oam-action="leo_checkout"]');
  await expect(pay).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  await onCheckoutArrival?.();
  await pay.tap();
  await page.locator('[data-pack-confirm="true"]').tap();
  const checkout = page.locator('.modal-checkout');
  for (const digit of String(total)) await checkout.locator('.checkout-key', { hasText: new RegExp(`^${digit}$`) }).tap();
  await checkout.locator('.checkout-confirm-btn').tap();

  await payWalletExact(checkout, total);
  await expect(status).toContainText(/Paid · Exit Open|已结账/);
  // 付款是服务端权威结算：等权威经济状态真的扣了钱（SAVE_CLOUD）
  await expect.poll(async () => (await readEconomy(page)).coins, { timeout: scaledTimeout('SAVE_CLOUD') }).toBe(before.coins - total);
  const after = await readEconomy(page);
  for (const [sku] of items) expect(after.pantry[sku] ?? 0).toBe(before.pantry[sku] ?? 0);
  expect(after.physical).toMatchObject({
    stacks: expect.arrayContaining(items.map(([sku, qty]) => expect.objectContaining({
      sku,
      quantity: qty,
      location: { kind: 'bag', bagId: 'bag_starter_backpack' },
    }))),
  });
}

export function buyAppleAndWater(page: Page, onCheckoutArrival?: () => Promise<void>) {
  return buyMarketItems(page, [['apple', 1], ['bottled_water', 1]], onCheckoutArrival);
}

export async function leaveSupermarket(page: Page) {
  // The market HUD walks to the entrance before shopping and to the exit after payment.
  // It also keeps the normal checkout, one-way and employee gates active.
  await page.locator('[data-scene-hud="supermarket"]').getByRole('button', { name: '回到小镇地图' }).tap();
  await expect(page).toHaveURL(/#\/town$/, { timeout: scaledTimeout('NAVIGATION', 30_000) });
}
/** 世界坐标 (x, y) 这一刻是不是干净的地面：是就返回它的屏幕坐标；被设施或人物挡着、不在画面里，返回 null（只看这一刻，不等） */
export function clearMarketGround(page: Page, x: number, y: number): Promise<{ x: number; y: number } | null> {
  return page.locator('.market-2d-svg').evaluate((node: SVGSVGElement, at) => {
    const matrix = node.getScreenCTM();
    if (!matrix) return null;
    const p = new DOMPoint(at.x, at.y).matrixTransform(matrix);
    const hit = document.elementFromPoint(p.x,p.y);
    if (!hit?.closest('.market-2d-svg') || hit.closest('[data-market-sku],[data-market-station],[data-market-door],[data-market-zone-focus],.market-player,[data-npc-id],[data-entity="pet"]')) {
      return null;
    }
    return { x: p.x, y: p.y };
  }, { x, y });
}

export async function tapMarketGround(page: Page, x: number, y: number): Promise<void> {
  // 落点可能被暂时挡住（路过的顾客、跟着的小伙伴、刚借到还在滚过来的推车）：等到它是干净的地面再点。
  // 一直被挡（点在设施上，或者一直有人站在那儿）照旧失败，不会隔着人去点
  await expect.poll(() => clearMarketGround(page, x, y), { timeout: scaledTimeout('ACTOR_ARRIVED'), message: `市场地面 (${x}, ${y}) 上没有别的东西挡着` }).not.toBeNull();
  const spot = (await clearMarketGround(page, x, y))!;
  await page.touchscreen.tap(spot.x, spot.y);
}

/** The first tap asks the current holder to park. Only a parked trolley can be picked up. */
export async function borrowRestockTrolley(page: Page): Promise<void> {
  const parked = page.locator('[data-market-station="warehouse_trolley"] > .market-station-art > *').first();
  const held = page.locator('.market-player .prop-trolley:visible');
  const timeout = scaledTimeout('ACTOR_ARRIVED', 60_000);
  const inUse = await page.locator('.world-npc .prop-trolley').count() > 0;
  await tapMarketStation(page, 'warehouse_trolley');
  if (inUse) {
    await expect(parked.or(held).first()).toBeAttached({ timeout });
    if (!(await held.count())) await tapMarketStation(page, 'warehouse_trolley');
  }
  await expect(held).toHaveCount(1, { timeout });
}
