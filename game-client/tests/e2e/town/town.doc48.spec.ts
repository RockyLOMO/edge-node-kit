/**
 * 48 号 iPad 实测（按文件名归入 town 域）：
 * 四辆车按真实车道跑、站牌面板（只有一条线经过的站跳过「选线路」）、
 * 点停稳开门的车 = 走到车门直接进入「选目的站 + 现金 / 刷卡」、现金乘车到站自动安全下车、
 * 进小镇读公交卡不把没上传的进度标成「已同步」，以及 §9 的帧脚本对照（同一页面里关掉公交运行时量无车基线）。
 *
 * 真实时间窗口包含车辆时刻表、同一按钮的连点保护及性能采样（走动、站台静止、行驶）。
 * 其余都等真实业务状态。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import type { Page, Response } from '@playwright/test';
import { DIRECT_REPEAT_GUARD_MS } from '../../../src/core/interaction/activation';
import { buildTownRoadNetwork } from '../../../src/core/scene/town/townRoadNetwork';
import { BUS_FLEET_SEEDS, BUS_VEHICLE, busDoorAt } from '../../../src/core/scene/bus_company/busContracts';
import { busStopAnchors48 } from '../../../src/core/scene/town/townProps';
import { BUS_WINDOW_LAYOUT } from '../../../src/core/scene/bus_company/busCabinMap';
import { injectWeather, weatherDto } from '../weatherFixture';
import { createCharacter, dismissGuide, expect, expectInvariant, gotoScene, openApp, readEconomy, readSave, SUB, tapWhenClear, test, waitAnimationFrames, waitCloudSaved, waitForSceneCameraSettled } from '../helpers';
import { openScene } from '../domains/fixture';
import { checkTownCamera, startTownFrames, stopTownFrames, townDiagnostics, townGraphics } from './townPerformance';
import { MAGIC as MAGIC_STOP, playerWorld, waitPlayerStill, walkToMagicStreetStop } from '../domains/townWalk';

const roads = buildTownRoadNetwork();
const BUS = '.town-bus';
/** 排错用：PLAN48_SHOTS=<目录> 时在流程的几个节点截图（平时不截，不影响用例） */
const shots = process.env.PLAN48_SHOTS ?? '';
const ridePerfOut = process.env.PLAN48_PERF_OUT ?? '';

async function rideSample(page: Page, phase: 'walk' | 'idle' | 'cabin' | 'outside', busId?: string, action?: () => Promise<void>) {
  const diagnostics = phase === 'outside' ? await townDiagnostics(page) : undefined;
  let stats, cdp;
  try {
    await Promise.all([startTownFrames(page, phase, busId), diagnostics?.begin()]);
    if (action) await action();
    else await waitAnimationFrames(page, 8, phase === 'idle' ? 2200 : 1800); // 站台自然等候，车内 / 车外仍各 1.8 秒
    [stats] = await Promise.all([stopTownFrames(page), diagnostics?.end()]);
  } finally {
    cdp = await diagnostics?.finish();
  }
  const report = { phase, busId, graphics: await townGraphics(page), cdp, ...stats };
  mkdirSync(ridePerfOut, { recursive: true });
  writeFileSync(join(ridePerfOut, `plan48-ride-${phase}.json`), JSON.stringify(report, null, 2) + '\n');
  expect(stats.busCount, phase + ' 采样期间公交车应保持挂载').toBe(4);
  if (phase === 'idle') {
    expect(stats.frames).toBeGreaterThan(0);
    expect(stats.movingFrames, '站台静止采样期间主角没有移动').toBe(0);
    expect(stats.cameraChanges, '站台静止采样期间镜头没有移动').toBe(0);
    expect(stats.projectionChanges).toBe(0);
    expect(stats.weatherChanges).toBe(0);
    return;
  }
  expect(stats.movingFrames, phase + ' 必须在真实移动中采样').toBeGreaterThan(0);
  if (phase === 'cabin') {
    expect(stats.cameraChanges).toBe(0);
    expect(stats.projectionChanges).toBe(0);
    expect(stats.weatherChanges).toBe(0);
  } else if (phase === 'outside') {
    expect(stats.cameraChanges).toBeGreaterThan(0);
    expect(stats.projectionChanges).toBeGreaterThan(0);
    expect(stats.staleFrames).toBe(0);
    expect(stats.weatherChanges).toBeGreaterThan(0);
  }
}
async function shot(page: Page, name: string): Promise<void> {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}.png`) });
}

/** Read both views in one animation frame. The projected road must put this bus at the sill. */
async function readWindowView(page: Page, busId: string) {
  const frame = await page.locator('[data-transit-map]').evaluate((el, id) => {
    const town = document.querySelector<SVGSVGElement>('svg.town-2d-svg')!;
    const bus = town.querySelector<SVGGElement>(`[data-bus-id="${id}"]`)!;
    const x = Number(bus.dataset.busX), y = Number(bus.dataset.busY);
    const road = el.querySelector<SVGUseElement>('[data-window-ground]')!;
    const matrix = road.transform.baseVal.getItem(0).matrix;
    const ground = document.getElementById(road.getAttribute('href')!.slice(1));
    const views = [...el.querySelectorAll<SVGGElement>('[data-window-source^="bld_"]')];
    const materials = ['--ov-sky-top', '--tw-dark', '--tw-wet-road', '--tw-snow-grass'];
    return {
      x, y, doorOpen: bus.dataset.doorOpen === 'true', viewX: matrix.a * x + matrix.c * y + matrix.e, viewY: matrix.b * x + matrix.d * y + matrix.f,
      matchesGround: ground === town.querySelector('[data-layer="environment"]') && !!ground?.querySelector('[data-town-ground]'),
      facades: views.map(view => {
        const source = view.dataset.windowSource!;
        const building = source.slice('bld_'.length);
        const use = view.querySelector<SVGUseElement>('use')!;
        const href = use.getAttribute('href');
        if (!href?.startsWith('#') || href.length < 2) throw new Error('车窗缺少同文档立面引用 ' + source);
        const matches = document.querySelectorAll('#' + CSS.escape(href.slice(1)));
        const art = matches[0];
        const roots = town.querySelectorAll(`.tw-bld[data-town-building="${CSS.escape(building)}"]`);
        const root = roots[0];
        const store = art?.closest('svg[data-scene-art-store] > defs')?.parentElement;
        const bounds = use.getBBox();
        if (matches.length !== 1 || !art.matches('.tw-bld-art') || art.getAttribute('data-art-owner') !== source ||
            document.querySelectorAll(`.tw-bld-art[data-art-owner="${CSS.escape(source)}"]`).length !== 1 ||
            roots.length !== 1 || !root.querySelector('.tw-bld-hit') ||
            !(root.contains(art) || (store && store.parentElement === town.parentElement && !town.contains(store))) ||
            !(bounds.width > 0 && bounds.height > 0)) {
          throw new Error('车窗引用未匹配可绘制的原立面和交互根 ' + source);
        }
        return root.getAttribute('data-town-building');
      }),
      materials: materials.every(key => town.style.getPropertyValue(key) !== '' &&
        town.style.getPropertyValue(key) === (el as SVGSVGElement).style.getPropertyValue(key)),
      phase: town.dataset.townPhase,
    };
  }, busId);
  expect(frame.matchesGround).toBe(true);
  expect(frame.materials).toBe(true);
  expect(Math.abs(frame.viewX - BUS_WINDOW_LAYOUT.centerX)).toBeLessThan(.25);
  expect(Math.abs(frame.viewY - BUS_WINDOW_LAYOUT.baseY)).toBeLessThan(.25);
  expect(frame.facades).not.toContain(null);
  expect(frame.facades.length).toBeGreaterThan(0);
  return frame;
}
/** 上下客都走右前方的同一扇门，落点用各站实际编译的人行道锚点。 */
const platforms = busStopAnchors48();
const MAGIC = { ...MAGIC_STOP, ...platforms.find(s => s.id === 'bus_magic')! };
const MARKET = platforms.find(s => s.id === 'bus_market')!;

/** Observe the rendered actor, including intermediate contacts before an instant local server reply. */
async function observeThreshold(page: Page, busId: string) {
  return page.locator('[data-town-player="true"]').evaluateHandle((el, id) => {
    const bus = document.querySelector<SVGGElement>('.town-bus[data-bus-id="' + id + '"]')!;
    const points: { x: number; y: number; open: boolean; exclusive: boolean; walkingToDoor: boolean }[] = [];
    const observer = new MutationObserver(() => {
      const match = /translate\(\s*(-?[\d.]+)[ ,]+(-?[\d.]+)/.exec(el.getAttribute('transform') ?? '');
      if (!match || getComputedStyle(el).display === 'none') return;
      const back = el.querySelector('.dir-up');
      points.push({ x: Number(match[1]), y: Number(match[2]),
        walkingToDoor: el.classList.contains('is-walking') && el.getAttribute('data-facing') === 'up' &&
          !!back && getComputedStyle(back).display !== 'none',
        open: bus.dataset.busPhase === 'boarding' && bus.dataset.doorOpen === 'true' && bus.dataset.busStop === 'bus_magic',
        exclusive: !document.querySelector('[data-transit-player], [data-window][data-occupant="player"]') });
    });
    observer.observe(el, { attributes: true, attributeFilter: ['transform'] });
    return { points, stop: () => observer.disconnect() };
  }, busId);
}

/** Optional evidence. Only photograph moving vehicles already in the player's viewport. */
async function captureApproach(page: Page, signal: AbortSignal): Promise<void> {
  const captured = new Set<string>();
  const last = new Map<string, string>();
  while (!signal.aborted && captured.size < 2) {
    const visible = await page.locator(BUS).evaluateAll(nodes => nodes.flatMap(node => {
      const bus = node as SVGGElement;
      const box = bus.querySelector('.town-bus-hit')!.getBoundingClientRect();
      const { busId, busX, busY, busView, doorOpen } = bus.dataset;
      if (doorOpen !== 'false' || box.width < 44 || box.left < 0 || box.right > innerWidth || box.top < 0 || box.bottom > innerHeight) return [];
      return [{ busId: busId!, point: busX + '/' + busY, turn: busView?.length === 2 }];
    }));
    for (const bus of visible) {
      const name = bus.turn ? '03a-bus-turn' : '03b-bus-on-road';
      const prior = last.get(bus.busId);
      last.set(bus.busId, bus.point);
      if (prior && prior !== bus.point && !captured.has(name) && !signal.aborted) {
        await shot(page, name);
        captured.add(name);
        break;
      }
    }
    if (!signal.aborted) await waitAnimationFrames(page, 4, 170);
  }
}

interface BusState {
  busId: string;
  busRoute: string;
  busPhase: string;
  busStop?: string;
  doorOpen?: string;
  tappable?: string;
  offscreen?: string;
  busX?: string;
  busY?: string;
  /** 读这一组坐标时的页面时间（毫秒）：采样间隔不是精确的 0.5 秒，瞬移判定按实际经过的时间算 */
  t: number;
}

const busStates = (page: Page): Promise<BusState[]> =>
  page.locator(BUS).evaluateAll((els) => els.map((el) => ({ ...(el as HTMLElement).dataset, t: performance.now() }) as unknown as BusState));

test('48 公交：四辆车都在车行面上连续行驶，不瞬移、不多出节点 @town', async ({ page }) => {
  await openScene(page, 'town');
  await expect(page.locator(BUS)).toHaveCount(4);
  const routes = (await busStates(page)).map((b) => b.busRoute).sort();
  expect(routes).toEqual(['bus_1', 'bus_1', 'bus_2', 'bus_2']);
  // 营运时段（端到端时钟 10:30）：没有车停在车库里
  expect((await busStates(page)).every((b) => b.busPhase !== 'parked' && b.busPhase !== 'ready')).toBe(true);

  // 10 秒观察窗（真实时间语义）：每 0.5 秒记一次四辆车的世界坐标和读到那一刻的页面时间
  const track = new Map<string, Array<{ x: number; y: number; phase: string; t: number }>>();
  for (let i = 0; i < 20; i += 1) {
    for (const b of await busStates(page)) {
      const list = track.get(b.busId) ?? [];
      list.push({ x: Number(b.busX), y: Number(b.busY), phase: b.busPhase, t: b.t });
      track.set(b.busId, list);
    }
    await waitAnimationFrames(page, 6, 500);
  }
  let moved = 0;
  for (const [busId, samples] of track) {
    expect(samples.length, busId).toBe(20);
    let travelled = 0;
    for (let i = 0; i < samples.length; i += 1) {
      const p = samples[i]!;
      expect(Number.isFinite(p.x) && Number.isFinite(p.y), `${busId} 第 ${i} 次采样没有坐标`).toBe(true);
      // 车身中心始终在车行面上（不在人行道、广场或草地上）
      expect(roads.isOnVehicle(p.x, p.y), `${busId} 在 (${p.x},${p.y}) 阶段 ${p.phase} 不在车行面上`).toBe(true);
      if (i === 0) continue;
      const q = samples[i - 1]!;
      const step = Math.hypot(p.x - q.x, p.y - q.y);
      const dt = (p.t - q.t) / 1000;
      // 瞬移判定：两次采样之间最多走「最高车速 × 实际经过的时间」，再加一帧的量（DOM 上的坐标是上一帧写的；
      // 机器卡顿时模拟单帧最多补 250 毫秒 = 65 单位）。坐标是按帧写进 DOM 的，采样间隔本身也有抖动，所以不写死 0.5 秒
      expect(step, `${busId} 第 ${i} 次采样在 ${dt.toFixed(2)} 秒内移动了 ${step.toFixed(0)}`).toBeLessThanOrEqual(260 * dt + 65);
      travelled += step;
    }
    if (travelled > 120) moved += 1;
  }
  // 同一条线的两班车按「发车间隔 ≥ 180 秒」排班（48 号 §4.1），而环线跑一圈只要 180–197 秒：每条线总有一辆车
  // 在首站关门待班，约占一半的时间。所以任一时刻在开的通常是每条线各一辆（停站 8 秒的那几秒还不走）。
  // 这里要求 10 秒里至少有一辆车真的在走（走了 120 个单位以上）；四辆全部纹丝不动才算公交没在运行
  expect(moved, '10 秒里在开的车').toBeGreaterThanOrEqual(1);
  // 节点不增不减：四辆车各一个节点，没有每帧新建节点
  await expect(page.locator(BUS)).toHaveCount(4);
});

test('48 公交：只有一条线经过的站跳过「选线路」；选目的站后显示下一班到站时间，可以取消 @town', async ({ page }) => {
  // 走到站牌是一段真实的走路（约 1 分多钟），再加面板上的操作
  test.setTimeout(scaledTimeout('TEST_TOTAL', 360_000));
  await openScene(page, 'town');
  await walkToMagicStreetStop(page);
  await shot(page, '01-magic-street-stop');
  // 点站牌的牌面（整个站牌的上半截）：牌子的杆子和旁边线路牌的点击热区挨着，点站牌的正中会落到线路牌上
  const signBox = (await page.locator(MAGIC.sign).boundingBox())!;
  await tapWhenClear(page, page.locator(MAGIC.sign), { position: { x: signBox.width / 2, y: 60 }, message: '魔法街站牌一直被挡住' });
  // 单线站：直接是目的站列表，没有「选线路」那一页
  const panel = page.locator('[data-bus-stop-panel][data-bus-stop="bus_magic"]');
  await expect(panel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await expect(panel).toHaveAttribute('data-bus-stop-panel', 'destinations');
  await expect(page.locator('[data-oam-action^="line_"]')).toHaveCount(0);
  // 只列这一站之后按行驶顺序能到的站（1 路：超市、公园、银行、中央广场），永远不含当前站
  await expect(panel.locator('[data-oam-action^="to_"]')).toHaveCount(4);
  await expect(page.locator('[data-oam-action="to_bus_magic"]')).toHaveCount(0);
  await expect(panel.locator('[data-oam-action="to_bus_market"]')).toBeVisible();
  await shot(page, '02-destinations');

  // 本用例验证「选目的站 → 等下一班车 → 取消等车」；在点击目的站前确认当前没有 1 路公交正在本站开门或 500u 内驶来（有则先等它关门，不卡在首站 headway 的 depart/stopped 态）
  await expect
    .poll(
      async () => {
        const list = await busStates(page);
        return list.some(
          (b) =>
            b.busRoute === 'bus_1' &&
            ((b.busStop === 'bus_magic' && b.doorOpen === 'true') ||
              ((b.busPhase === 'approach' || b.busPhase === 'cruise' || b.busPhase === 'slow') &&
                Math.hypot(Number(b.busX ?? 0) - MAGIC_STOP.stopX, Number(b.busY ?? 0) - MAGIC_STOP.waitY) < 500)),
        );
      },
      { timeout: scaledTimeout('START_GATE', 60_000), message: '正在进站或开门停靠魔法街站的 1 路公交一直没有关门' },
    )
    .toBe(false);

  await panel.locator('[data-oam-action="to_bus_market"]').tap();
  await expect(panel).toHaveAttribute('data-bus-stop-panel', 'waiting');
  await expect(panel.locator('[data-oam-action="next_bus"]')).toContainText(/Arriving now|Coming in|No more buses/);
  await shot(page, '03-waiting');
  // 面板关掉后状态条还在：去哪一站、等多久
  await expect(page.locator('[data-bus-chip="waiting"]')).toBeVisible();
  await panel.locator('[data-oam-action="stop_waiting"]').tap();
  await expect(panel).toHaveCount(0);
  await expect(page.locator('[data-bus-chip="waiting"]')).toHaveCount(0);
  // 没有预约、没有扣钱
  const economy = await readEconomy(page);
  expect(economy.busRide ?? null).toBeNull();
});

test('48 公交：进小镇时读公交卡只是读——「到访小镇」照常待同步并传到云端，不被标成「已同步」 @town', async ({ page }) => {
  // 回归（2026-12-11 三台机器的门禁：32-parent-cloud 的「冲突」用例在测试服1 上失败）。进小镇会读一次公交卡和进行中的乘车，
  // 当时走的是「对齐本地镜像」那条路：它把本地当前版本整个记成已上传，刚写进本地的「到访小镇」就再也没传，另一台设备看不到
  test.setTimeout(scaledTimeout('TEST_TOTAL', 240_000));
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  // 新角色第一次上传后，等本机真的记下「云端已有」再往下（SAVE_CLOUD）；进小屋的「到访」还在待同步里，这里不等它
  await waitCloudSaved(page, 1, { allowPending: true, message: '新角色的第一次上传没有在本机记下' });
  const id = String((await readSave(page))!.profile!.characterId);

  // 进小镇：公交运行时启动时读两次权威投影（公交卡、进行中的乘车）。等这两个请求都回来了再往下
  let economyReads = 0;
  const countEconomy = (res: Response): void => {
    if (/\/api\/v1\/saves\/[^/]+\/economy$/.test(res.url())) economyReads += 1;
  };
  page.on('response', countEconomy);
  await gotoScene(page, 'town');
  await expect(page.locator(BUS)).toHaveCount(4);
  await expect.poll(() => economyReads, { message: '进小镇没有读公交卡和进行中的乘车' }).toBeGreaterThanOrEqual(2);
  page.off('response', countEconomy);
  const cloudVisitsTown = async () => Number(((await readSave(page, id))?.progress?.visited as Record<string, number> | undefined)?.town ?? 0);
  await expect.poll(cloudVisitsTown, { message: '到访小镇没有获得服务端确认' }).toBeGreaterThan(0);
  const visits = await cloudVisitsTown();
  await expectInvariant(
    page,
    async () => {
      expect(await cloudVisitsTown(), '读公交卡不得改变到访次数').toBe(visits);
    },
    { durationMs: 1500, stepFrames: 6 },
  );

  // 回角色选择：对账把还没传的进度传上去（SAVE_CLOUD），云端那一份里有这次到访
  await page.goto(SUB);
  await expect(page.locator('.profiles')).toBeVisible();
  await expect.poll(cloudVisitsTown, { timeout: scaledTimeout('SAVE_CLOUD', 30_000), message: '到访小镇的进度没有传到云端' }).toBeGreaterThan(0);
});

test('48 公交：点停稳开门的车 → 选目的站 → 现金上车 → 到站自动安全下车，钱只少 3 币 @town', async ({ page }) => {
  // 车辆时刻表是真实时间：走到站牌约 1 分多钟，最坏情况要等一整轮（3 分多钟）才有 1 路在魔法街停稳开门，再坐一段车
  test.setTimeout(scaledTimeout('TEST_TOTAL', 480_000));
  const rain = process.env.PLAN48_WEATHER === 'rain';
  if (rain) await injectWeather(page, weatherDto('rain', 2, 18, '上海'), { wet: 55, puddle: 40, snow: 0, ageMin: 0 });
  await openScene(page, 'town');
  await expect(page.locator(BUS), '小镇必须已挂载四辆公交车，含屏外车辆').toHaveCount(4);
  expect((await busStates(page)).map(b => b.busId).sort()).toEqual(BUS_FLEET_SEEDS.map(b => b.id).sort());
  const watching = new AbortController();
  const approachShots = shots && !ridePerfOut ? captureApproach(page, watching.signal) : undefined;
  // 等一辆 1 路在魔法街停稳开门、可以点。车辆时刻表是真实时间（同线两班错开 3 分钟），最长要等一整轮：
  // 这是「定时事件的观察窗口」，用 START_GATE 那一类（写 UI_READY 会被它的硬上限 40 秒截断）
  const bus = page.locator(`${BUS}[data-bus-route="bus_1"][data-bus-stop="bus_magic"][data-door-open="true"][data-tappable="true"]`);
  let before: Awaited<ReturnType<typeof readEconomy>>;
  try {
    if (ridePerfOut) await rideSample(page, 'walk', undefined, () => walkToMagicStreetStop(page));
    else await walkToMagicStreetStop(page);
    if (ridePerfOut && !shots) {
      await waitPlayerStill(page);
      await waitForSceneCameraSettled(page, 'svg.town-2d-svg', 'viewBox');
      await checkTownCamera(page, MARKET.stopS, true);
      await rideSample(page, 'idle');
      await checkTownCamera(page, MARKET.stopS, true);
    }
    before = await readEconomy(page);
    expect(before.coins).toBeGreaterThanOrEqual(3);
    await expect(bus, '4 分钟内没有 1 路在魔法街停稳开门').toBeVisible({ timeout: scaledTimeout('START_GATE', 240_000) });
  } finally {
    watching.abort();
    await approachShots;
  }
  const busId = await bus.getAttribute('data-bus-id');
  const door = bus.locator('[data-bus-part="door"]');
  const hit = bus.locator('polygon.town-bus-hit');
  const exteriorParts = ['roof', 'wheel-arches', 'wheels', 'street-shadow', 'windshield', 'underbody',
    'wraparound-glass', 'front-display', 'mirrors', 'bumper', 'steering-column'];
  // The service keeps real dwell times while assertions run, so inspect this one arrival together.
  const [actor, opening] = await Promise.all([
    page.locator('[data-town-player] .actor-hit').boundingBox(),
    door.locator('[data-opening]').boundingBox(),
    checkTownCamera(page, MARKET.stopS),
    expect(bus).toHaveAttribute('data-bus-view', 'E'),
    expect(hit).toBeVisible(),
    expect(hit).toHaveCount(1),
    expect(door).toHaveCount(1),
    expect(door.locator('[data-bus-leaf]')).toHaveCount(2),
    expect(door.locator('[data-opening]')).toHaveAttribute('height', String(BUS_VEHICLE.door.height)),
    expect(door.locator('[data-opening]')).toHaveAttribute('width', String(BUS_VEHICLE.door.width)),
    expect(door.locator('[data-bus-part="steps"]')).toHaveAttribute('opacity', '1'),
    expect(bus.locator('[data-window="driver"]')).toHaveAttribute('data-facing', 'right'),
    expect(bus.locator('[data-window="driver"] .is-seated-side').first()).toBeVisible(),
    expect(bus.locator('[data-window="driver"] [data-gesture-prop="steering_wheel"]')).toHaveCount(1),
    ...exteriorParts.map(item => expect(bus.locator('[data-bus-part="' + item + '"]')).toBeVisible()),
  ]);
  expect(opening!.height).toBeGreaterThanOrEqual(actor!.height);
  expect(opening!.width).toBeGreaterThanOrEqual(actor!.width);
  await shot(page, '04-bus-at-stop');
  await tapWhenClear(page, hit, { message: '停着的公交车一直点不到' });

  // 点车 = 走到车门，直接进入「选目的站」（单线站不选线路）。
  // 必须真的走到车门下面（上车点在车门正南的人行道上）：寻路会在候选点里挑最近的，不能「本来就站在排队位旁边」就算到了
  const panel = page.locator('[data-bus-stop-panel][data-bus-stop="bus_magic"]');
  await expect(panel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
  await waitPlayerStill(page);
  const atDoor = await playerWorld(page);
  expect(Math.hypot(atDoor.x - MAGIC.boarding.x, atDoor.y - MAGIC.boarding.y), `点车之后人应该站在车门下面，实际在 (${atDoor.x},${atDoor.y})`).toBeLessThanOrEqual(BUS_VEHICLE.stopTolerance);
  await expect(panel).toHaveAttribute('data-bus-stop-panel', 'destinations');
  await panel.locator('[data-oam-action="to_bus_market"]').tap();

  // 现金 / 刷卡两个动作并存（没有卡：刷卡禁用）；付款只由这一下点击发起。
  // 车已经停在站上：选完目的站面板是就地从「等车」换成「上车付款」的——内容必须真的换过来（不能只剩一个标记），
  // 两个付款按钮要真的露在画面里（不能被面板自己的滚动区裁掉）
  await expect(panel).toHaveAttribute('data-bus-stop-panel', 'boarding');
  await expect(panel.locator('[data-oam-action="pay_cash"]')).toBeEnabled();
  await expect(panel.locator('[data-oam-action="pay_card"]')).toBeDisabled();
  await expect(panel.locator('[data-oam-action="pay_cash"]')).toBeInViewport();
  await expect(panel.locator('[data-oam-action="pay_card"]')).toBeInViewport();
  await expect(panel.locator('[data-oam-action="next_bus"]')).toHaveCount(0);
  await expect(panel.locator('[data-oam-action="pay_cash"]')).toContainText('3 coins');
  await shot(page, '05-boarding-pay');
  const threshold = busDoorAt({ ...MAGIC.stopS, heading: 0 });
  const track = await observeThreshold(page, busId!);
  await panel.locator('[data-oam-action="pay_cash"]').tap();
  if (shots) {
    await page.waitForFunction(({ track, y }) => track.points.some(p => p.walkingToDoor && p.y < y),
      { track, y: MAGIC.boarding.y + (threshold.y - MAGIC.boarding.y) / 3 }, { timeout: scaledTimeout('SAVE_CLOUD', 30_000) });
    await shot(page, '05a-walk-to-threshold');
  }

  // 上车：乘车 HUD 出现，跟车视角默认开（司机面板上也有同名的跟车按钮，只在乘车卡里找）
  const hud = page.locator('[data-bus-ride-hud]');
  await expect(hud).toHaveAttribute('data-ride-state', 'aboard', { timeout: scaledTimeout('SAVE_CLOUD', 30_000) });
  const steps = await track.evaluate(t => { t.stop(); return t.points; });
  await track.dispose();
  const approaching = steps.filter(p => p.y < MAGIC.boarding.y - BUS_VEHICLE.stopTolerance &&
    p.y > threshold.y + BUS_VEHICLE.stopTolerance);
  expect(approaching.length, '人行道至车门必须有连续可见的脚步').toBeGreaterThan(1);
  expect(approaching.every(p => p.walkingToDoor), '付款完成后要收起钱，转身朝门走').toBe(true);
  expect(steps.every(p => p.open && p.exclusive && p.y >= threshold.y - BUS_VEHICLE.stopTolerance)).toBe(true);
  const last = steps.at(-1)!;
  expect(Math.hypot(last.x - threshold.x, last.y - threshold.y), '离地前须走到当前车辆的真实门槛').toBeLessThanOrEqual(BUS_VEHICLE.stopTolerance);
  // 「下车结算」只持续一次服务端往返（本机服务端几十毫秒就回了）：断言的轮询去抓这一个瞬时状态会漏
  // （本机复跑时轮到 18 次「在车上」之后直接读到「已收起」）。所以趁人在车上，先在页面里记下乘车卡状态的
  // 每一次变化（只读 DOM，不碰业务），到站后核对完整顺序
  await hud.evaluate((el) => {
    const node = el as HTMLElement & { __rideStates?: string[] };
    const log: string[] = [];
    new MutationObserver(() => log.push(node.dataset.rideState!)).observe(node, { attributes: true, attributeFilter: ['data-ride-state'] });
    node.__rideStates = log;
  });
  const cabin = hud.locator('[data-transit-map]');
  await expect(cabin).toBeVisible();
  const firstView = await readWindowView(page, busId!);
  expect(firstView.facades).toContain('home');
  expect(firstView.facades).not.toContain('boutique');
  const weather = cabin.locator('[data-window-weather] .weather-layer');
  const driver = cabin.locator('[data-transit-occupant="crew"]');
  const bell = cabin.locator('.transit-bell');
  const market = hud.locator('[data-route-stop="bus_market"]');
  // Inspect the same live departure in parallel. Serial cross-process reads can outlast the ride.
  await Promise.all([
    expect(hud.locator('[data-bus-follow-camera="on"]')).toBeVisible(),
    expect(weather).toHaveCount(1),
    expect(cabin.locator('[data-transit-player]')).toBeVisible(),
    expect(cabin.locator('[data-transit-pet]')).toBeVisible(),
    expect(driver).toHaveAttribute('data-facing', 'right'),
    expect(driver.locator('.is-seated-side').first()).toBeVisible(),
    expect(driver.locator('[data-gesture-prop="steering_wheel"]')).toBeVisible(),
    expect(page.locator('[data-town-player]')).toBeHidden(),
    expect(page.locator('[data-town-pet]')).toBeHidden(),
    expect(cabin.locator('[data-transit-seat]')).toHaveCount(8),
    expect(hud.locator('[data-route-stop]')).toHaveCount(5),
    expect(hud.locator('[data-bus-get-off]')).toBeDisabled(),
    expect.poll(async () => (await hud.innerText()).replace(/\s+/g, ' '),
      { timeout: scaledTimeout('UI_READY', 5_000), message: '上车后乘车卡上的下一站' }).toMatch(/Next: Supermarket/),
    expect.poll(async () => (await readEconomy(page)).coins, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) }).toBe(before.coins - 3),
    expect(bell).toHaveAttribute('aria-pressed', 'false'),
    expect(bell.locator('.bell-idle text').first()).toHaveText('Get off next'),
    expect(bell.locator('.bell-idle text').last()).toBeVisible(),
    ...[bell, market, cabin.locator('.transit-exit'), cabin.locator('[data-transit-seat="A4"]')].map(async button => {
      const bounds = await button.boundingBox();
      expect(Math.min(bounds!.width, bounds!.height)).toBeGreaterThanOrEqual(44);
    }),
    shot(page, '05a-magic-street'),
  ]);
  if (rain) {
    await expect(weather).toHaveAttribute('data-weather', 'rain');
    await expect(weather.locator('.wl-rain.is-on .wl-drop').first()).toBeAttached();
    if (process.env.E2E_CLOCK === '18:30') expect(firstView.phase).toBe('dusk');
  }
  const riding = await readEconomy(page);
  expect(riding.busRide?.status).toBe('aboard');
  expect(riding.busRide?.busId).toBe(busId);

  // Ring and cancel on the same leg, before walking to seats. Once the doors open a request
  // is consumed and a second press correctly requests the following stop instead of cancelling.
  await bell.tap();
  await expect(bell).toHaveAttribute('aria-pressed', 'true');
  await Promise.all([
    // Ring and Cancel target the same physical button. Start the shared repeat
    // interval from the confirmed press, independent of tracing or screenshots.
    waitAnimationFrames(page, 4, DIRECT_REPEAT_GUARD_MS),
    expect(cabin).toHaveAttribute('data-requested-stop', 'bus_market'),
    expect(bell.locator('.bell-requested text').first()).toBeVisible(),
    expect(bell.locator('.bell-requested text').last()).toContainText('取消'),
    expect(bell.locator('.bell-idle text').first()).toBeHidden(),
    shot(page, '05b-stop-request'),
  ]);
  await bell.tap();
  await Promise.all([
    expect(cabin).toHaveAttribute('data-requested-stop', ''),
    expect(bell).toHaveAttribute('aria-pressed', 'false'),
    expect(bell.locator('.bell-idle text').first()).toBeVisible(),
  ]);
  const exterior = page.locator('svg.town-2d-svg');
  const movingBus = page.locator(`${BUS}[data-bus-id="${busId}"]`);
  if (ridePerfOut) {
    // Both windows belong to the first uninterrupted segment, before walking to seats.
    await expect.poll(async () => Number(await movingBus.getAttribute('data-bus-x')),
      { timeout: scaledTimeout('START_GATE', 120_000) }).toBeGreaterThan(firstView.x + 35);
    await rideSample(page, 'cabin', busId!);
    await hud.locator('.transit-view-toggle').tap();
    await expect(cabin).toBeHidden();
    await expect(movingBus).toBeInViewport();
    const beforeCamera = await checkTownCamera(page, MARKET.stopS);
    await rideSample(page, 'outside', busId!);
    const afterCamera = await checkTownCamera(page, MARKET.stopS);
    expect(afterCamera.x).toBeGreaterThan(beforeCamera.x);
    if (shots) {
      const x = Number(await movingBus.getAttribute('data-bus-x'));
      await shot(page, '05c-exterior-moving');
      await expect(movingBus).toHaveAttribute('data-door-open', 'false');
      expect(Number(await movingBus.getAttribute('data-bus-x'))).toBeGreaterThan(x);
    }
    await hud.locator('.transit-view-toggle').tap();
    await expect(cabin).toBeVisible();
  }
  const [coveredCamera, coveredWeather, coveredRect] = await Promise.all([
    exterior.getAttribute('viewBox'), weather.getAttribute('viewBox'), exterior.getAttribute('data-camera-rect'),
  ]);
  // Observe the real approach while the child walks inside. Waiting for both seat changes and
  // the exterior toggle first can miss the entire moving leg on a busy browser.
  const observeMarket = async () => {
    await expect(cabin.locator('[data-window-source="bld_supermarket"]')).toBeAttached({ timeout: scaledTimeout('START_GATE', 120_000) });
    await expect.poll(async () => Number(await movingBus.getAttribute('data-bus-x')),
      { timeout: scaledTimeout('START_GATE', 120_000) }).toBeGreaterThan(1970);
    const approach = await readWindowView(page, busId!);
    expect(approach.facades).toContain('supermarket');
    expect(approach.x).toBeGreaterThan(firstView.x);
    expect(approach.x).toBeLessThan(MARKET.stopS.x - BUS_VEHICLE.stopTolerance);
    expect(approach.doorOpen).toBe(false);
    await shot(page, '06b-market-approach');
    await expect.poll(async () => Number(await movingBus.getAttribute('data-bus-x')),
      { timeout: scaledTimeout('START_GATE', 120_000) }).toBeGreaterThan(approach.x);
  };
  const walkToFirstSeat = async () => {
    await market.tap();
    const bounds = (await cabin.boundingBox())!;
    await cabin.tap({ position: { x: bounds.width * 338 / 560, y: bounds.height * 186 / 300 } });
    await expect.poll(() => cabin.locator('[data-transit-player]').evaluate(el => {
      const pose = (el as SVGGElement).transform.baseVal.getItem(0).matrix;
      return Math.hypot(pose.e - 338, pose.f - 186);
    }), { timeout: scaledTimeout('ACTOR_ARRIVED', 5_000) }).toBeLessThan(10);
    await cabin.locator('[data-transit-seat="A4"]').tap();
    await expect(cabin).toHaveAttribute('data-seated', 'A4', { timeout: scaledTimeout('ACTOR_ARRIVED', 5_000) });
    await Promise.all([
      expect(cabin.locator('[data-transit-player]')).toHaveAttribute('data-facing', 'right'),
      expect(cabin.locator('[data-transit-player] .is-seated-side').first()).toBeVisible(),
      expect(cabin.locator('[data-transit-occupant]:not([data-facing="right"])')).toHaveCount(0),
      expect(cabin.locator('[data-transit-seat="A4"]')).toHaveAttribute('data-occupant', 'player'),
      shot(page, '06-aboard'),
    ]);
  };
  await Promise.all([observeMarket(), walkToFirstSeat()]);
  await cabin.locator('[data-transit-seat="B4"]').tap();
  await expect(cabin).toHaveAttribute('data-seated', 'B4', { timeout: scaledTimeout('ACTOR_ARRIVED', 5_000) });
  await Promise.all([
    expect(cabin.locator('[data-transit-player]')).toHaveAttribute('data-facing', 'right'),
    expect(cabin.locator('[data-transit-seat="A4"]')).toHaveAttribute('data-occupant', ''),
    expect(exterior).toHaveAttribute('viewBox', coveredCamera!),
    expect(exterior).toHaveAttribute('data-camera-rect', coveredRect!),
    expect(weather).toHaveAttribute('viewBox', coveredWeather!),
  ]);
  await hud.locator('.transit-view-toggle').tap();
  await expect(cabin).toBeHidden();
  const riderWindow = movingBus.locator('[data-window][data-occupant="player"]');
  await Promise.all([
    expect(movingBus).toBeInViewport(),
    checkTownCamera(page, MARKET.stopS),
    expect(page.locator('.town-2d-stage > .weather-layer')).toHaveCount(1),
    expect(riderWindow).toHaveCount(1),
    expect(riderWindow.locator('[data-window-pet]')).toBeVisible(),
    expect(riderWindow).toHaveAttribute('data-facing', 'right'),
    expect(riderWindow.locator('.is-seated-side').first()).toBeVisible(),
    shot(page, '06a-exterior-riding'),
  ]);
  await hud.locator('.transit-view-toggle').tap();
  await expect(cabin).toBeVisible();
  await expect(cabin).toHaveAttribute('data-seated', 'B4');
  await expect(weather).toHaveCount(1);

  // 到站：目的站到了，车停稳开门后自动安全下车（不需要孩子记得点「下车」）。
  // 魔法街 → 超市是一段真实的车程，按最长 2 分钟的观察窗口等（START_GATE 一类）
  await expect(page.locator(`${BUS}[data-bus-id="${busId}"][data-bus-stop="bus_market"][data-door-open="true"]`), '车没有在 2 分钟内开到超市站').toHaveAttribute('data-door-open', 'true', {
    timeout: scaledTimeout('START_GATE', 120_000),
  });
  const arrived = await readWindowView(page, busId!);
  expect(arrived.facades).toContain('bakery');
  expect(arrived.facades).not.toContain('home');
  await shot(page, '06c-market-arrival');
  // 停站 8 秒是真实时间语义（48 号 §12.2 的车辆数据：没人上下车停满 8 秒就关门、送客下车）：门开后要等满这一段，
  // 所以按定时事件的观察窗口等（基础值 20 秒 = 停站 8 秒 + 关门 + 结算）
  await expect(hud, '到目的站停满 8 秒后没有自动下车').toHaveAttribute('data-ride-state', 'none', { timeout: scaledTimeout('START_GATE', 20_000) });
  // 下车走的是服务端结算：乘车卡「在车上 → 下车结算 → 收起」，一步不少
  const states = await hud.evaluate((el) => ((el as HTMLElement & { __rideStates?: string[] }).__rideStates ?? []) as string[]);
  const path = states.filter((s, i) => i === 0 || s !== states[i - 1]);
  expect(path.slice(0, -2).every((s) => s === 'aboard'), `乘车卡的状态变化：${path.join(' → ')}`).toBe(true);
  expect(path.slice(-2), `乘车卡的状态变化：${path.join(' → ')}`).toEqual(['alighting', 'none']);
  await expect(cabin).toHaveCount(0);
  await expect(page.locator('.town-2d-stage > .weather-layer')).toHaveCount(1);
  await expect(page.locator('[data-town-player]')).toBeVisible();
  await expect(page.locator('[data-town-player]')).toBeInViewport();
  await expect(page.locator('[data-town-pet]')).toBeVisible();
  await expect(page.locator('[data-window][data-occupant="player"]')).toHaveCount(0);
  // 人落在超市站的下车点（人行道上），车继续跑
  await waitPlayerStill(page);
  const me = await playerWorld(page);
  await shot(page, '07-after-ride');
  expect(Math.hypot(me.x - MARKET.alight.x, me.y - MARKET.alight.y), `下车后人在 (${me.x},${me.y})`).toBeLessThan(30);
  await expect.poll(async () => (await readEconomy(page)).busRide ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) }).toBeNull();
  const after = await readEconomy(page);
  expect(after.coins).toBe(before.coins - 3);
  expect(after.busCard ?? null).toBeNull();
});

test('48 性能（§9）：同一页面里关掉公交运行时量无车基线，再打开量 4 车运行的帧脚本 p50 / p95 / p99 @town', async ({ page }) => {
  await openScene(page, 'town');
  await page.evaluate(() => (window as unknown as { __xiaowangRenderDebug?: { enable: () => void } }).__xiaowangRenderDebug?.enable());
  const snapshot = (): Promise<{
    scene: { scriptDurationMs: { p50: number; p95: number; p99: number; avg: number; count: number }; rawFrameIntervalMs: { p50: number; p95: number; p99: number }; domNodeCount: number; visibleEntityCount: number; totalEntityCount: number };
    global: { activeWorldRafCount: number; activeScopeCount: number };
  }> =>
    page.evaluate(() => {
      const api = (window as unknown as { __xiaowangRenderDebug: { snapshot: () => unknown } }).__xiaowangRenderDebug;
      const snap = api.snapshot() as {
        scenes: Array<{ sceneId: string; scriptDurationMs: { p50: number; p95: number; p99: number; avg: number; count: number }; rawFrameIntervalMs: { p50: number; p95: number; p99: number }; domNodeCount: number; visibleEntityCount: number; totalEntityCount: number }>;
        activeWorldRafCount: number;
        activeScopeCount: number;
      };
      const scene = snap.scenes.find((s) => s.sceneId === 'town');
      if (!scene) throw new Error('诊断里没有小镇场景');
      return { scene, global: { activeWorldRafCount: snap.activeWorldRafCount, activeScopeCount: snap.activeScopeCount } };
    });
  const setBus = (on: boolean): Promise<void> =>
    page.evaluate((v) => (window as unknown as { __xiaowangRenderDebug: { setBusRuntime: (on: boolean) => void } }).__xiaowangRenderDebug.setBusRuntime(v), on);

  /** 10 秒走动：每 1 秒点一次前方的地面，人物一直在走 */
  const walkTenSeconds = async (): Promise<void> => {
    const box = (await page.locator('[data-town-stage="true"]').boundingBox())!;
    for (let i = 0; i < 10; i += 1) {
      await page.mouse.click(box.x + box.width * (i % 2 === 0 ? 0.3 : 0.7), box.y + box.height * 0.72);
      await waitAnimationFrames(page, 8, 1000);
    }
  };

  const measure = async (busOn: boolean): Promise<Awaited<ReturnType<typeof snapshot>>> => {
    await setBus(busOn);
    await page.evaluate(() => (window as unknown as { __xiaowangRenderDebug: { reset: (id: string) => void } }).__xiaowangRenderDebug.reset('town'));
    await walkTenSeconds();
    return snapshot();
  };
  const baseline = await measure(false);
  const withBuses = await measure(true);
  await setBus(true);

  const ratio = withBuses.scene.scriptDurationMs.p95 / Math.max(baseline.scene.scriptDurationMs.p95, 0.01);
  const result = {
    viewport: '1180x820',
    clock: process.env.E2E_CLOCK ?? '10:30',
    baseline: { scriptMs: baseline.scene.scriptDurationMs, frameMs: baseline.scene.rawFrameIntervalMs, domNodes: baseline.scene.domNodeCount, visible: baseline.scene.visibleEntityCount, entities: baseline.scene.totalEntityCount },
    withBuses: { scriptMs: withBuses.scene.scriptDurationMs, frameMs: withBuses.scene.rawFrameIntervalMs, domNodes: withBuses.scene.domNodeCount, visible: withBuses.scene.visibleEntityCount, entities: withBuses.scene.totalEntityCount },
    scriptP95Ratio: Number(ratio.toFixed(3)),
    raf: withBuses.global.activeWorldRafCount,
    scopes: withBuses.global.activeScopeCount,
  };
  console.log(`[PLAN48_PERF] ${JSON.stringify(result)}`);
  const out = process.env.PLAN48_PERF_OUT ?? '';
  if (out) {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'plan48-perf.json'), `${JSON.stringify(result, null, 1)}\n`);
  }
  // 硬断言：两个窗口都采到了足够多的帧；四辆车只挂在场景的一个 RAF 上；节点数不随开关变化
  expect(baseline.scene.scriptDurationMs.count).toBeGreaterThanOrEqual(100);
  expect(withBuses.scene.scriptDurationMs.count).toBeGreaterThanOrEqual(100);
  expect(result.raf).toBe(1);
  expect(withBuses.scene.totalEntityCount).toBeGreaterThanOrEqual(baseline.scene.totalEntityCount);
  // 每帧脚本 p95 的上限沿用 43 号的 8 毫秒（无头浏览器软件光栅化，帧间隔不代表真机，只记录不断言）
  expect(withBuses.scene.scriptDurationMs.p95, `帧脚本 p95 ${withBuses.scene.scriptDurationMs.p95} ms`).toBeLessThanOrEqual(8);
});
