/**
 * 48 号 iPad 实测（按文件名归入 town 域）：
 * 四辆车按真实车道跑、站牌面板（只有一条线经过的站跳过「选线路」）、
 * 点停稳开门的车 = 走到车门直接进入「选目的站 + 现金 / 刷卡」、现金乘车到站自动安全下车、
 * 进小镇读公交卡不把没上传的进度标成「已同步」，以及 §9 的帧脚本对照（同一页面里关掉公交运行时量无车基线）。
 *
 * 用例里的固定等待只有两类「真实时间语义」：车辆时刻表的等车窗口（最长按 4 分钟计）、
 * 性能采样的 10 秒走动窗口（每一步停多久就统计多久）。其余都等真实业务状态。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import type { Page, Response } from '@playwright/test';
import { buildTownRoadNetwork } from '../../../src/core/scene/town/townRoadNetwork';
import { createCharacter, dismissGuide, expect, gotoScene, openApp, readEconomy, readSave, SUB, tapWhenClear, test, waitCloudSaved } from '../helpers';
import { openScene } from '../domains/fixture';
import { MAGIC as MAGIC_STOP, playerWorld, waitPlayerStill, walkToMagicStreetStop } from '../domains/townWalk';

const roads = buildTownRoadNetwork();
const BUS = '.town-bus';
/** 排错用：PLAN48_SHOTS=<目录> 时在流程的几个节点截图（平时不截，不影响用例） */
const shots = process.env.PLAN48_SHOTS ?? '';
async function shot(page: Page, name: string): Promise<void> {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}.png`) });
}
/** 魔法街站牌、上车点（后门正南的人行道）、这一站的下车点（超市站，世界坐标，取停靠几何） */
const MAGIC = { sign: MAGIC_STOP.sign, board: MAGIC_STOP.board, boarding: { x: 752, y: 720 }, alight: { x: 3270, y: 720 } };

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
    await page.waitForTimeout(500);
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
  for (let i = 0; i < 15; i++) {
    expect(await cloudVisitsTown(), '读公交卡不得改变到访次数').toBe(visits);
    await page.waitForTimeout(100);
  }

  // 回角色选择：对账把还没传的进度传上去（SAVE_CLOUD），云端那一份里有这次到访
  await page.goto(SUB);
  await expect(page.locator('.profiles')).toBeVisible();
  await expect.poll(cloudVisitsTown, { timeout: scaledTimeout('SAVE_CLOUD', 30_000), message: '到访小镇的进度没有传到云端' }).toBeGreaterThan(0);
});

test('48 公交：点停稳开门的车 → 选目的站 → 现金上车 → 到站自动安全下车，钱只少 3 币 @town', async ({ page }) => {
  // 车辆时刻表是真实时间：走到站牌约 1 分多钟，最坏情况要等一整轮（3 分多钟）才有 1 路在魔法街停稳开门，再坐一段车
  test.setTimeout(scaledTimeout('TEST_TOTAL', 480_000));
  await openScene(page, 'town');
  await walkToMagicStreetStop(page);
  const before = await readEconomy(page);
  expect(before.coins).toBeGreaterThanOrEqual(3);

  // 等一辆 1 路在魔法街停稳开门、可以点。车辆时刻表是真实时间（同线两班错开 3 分钟），最长要等一整轮：
  // 这是「定时事件的观察窗口」，用 START_GATE 那一类（写 UI_READY 会被它的硬上限 40 秒截断）
  const bus = page.locator(`${BUS}[data-bus-route="bus_1"][data-bus-stop="bus_magic"][data-door-open="true"][data-tappable="true"]`);
  await expect(bus, '4 分钟内没有 1 路在魔法街停稳开门').toBeVisible({ timeout: scaledTimeout('START_GATE', 240_000) });
  const busId = await bus.getAttribute('data-bus-id');
  await shot(page, '04-bus-at-stop');
  await tapWhenClear(page, bus.locator('.town-bus-hit'), { message: '停着的公交车一直点不到' });

  // 点车 = 走到车门，直接进入「选目的站」（单线站不选线路）。
  // 必须真的走到车门下面（上车点在车门正南的人行道上）：寻路会在候选点里挑最近的，不能「本来就站在排队位旁边」就算到了
  const panel = page.locator('[data-bus-stop-panel][data-bus-stop="bus_magic"]');
  await expect(panel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
  await waitPlayerStill(page);
  const atDoor = await playerWorld(page);
  expect(Math.hypot(atDoor.x - MAGIC.boarding.x, atDoor.y - MAGIC.boarding.y), `点车之后人应该站在车门下面，实际在 (${atDoor.x},${atDoor.y})`).toBeLessThan(40);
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
  await panel.locator('[data-oam-action="pay_cash"]').tap();

  // 上车：乘车 HUD 出现，跟车视角默认开（司机面板上也有同名的跟车按钮，只在乘车卡里找）
  const hud = page.locator('[data-bus-ride-hud]');
  await expect(hud).toHaveAttribute('data-ride-state', 'aboard', { timeout: scaledTimeout('SAVE_CLOUD', 30_000) });
  // 「下车结算」只持续一次服务端往返（本机服务端几十毫秒就回了）：断言的轮询去抓这一个瞬时状态会漏
  // （本机复跑时轮到 18 次「在车上」之后直接读到「已收起」）。所以趁人在车上，先在页面里记下乘车卡状态的
  // 每一次变化（只读 DOM，不碰业务），到站后核对完整顺序
  await hud.evaluate((el) => {
    const node = el as HTMLElement & { __rideStates?: string[] };
    const log: string[] = [];
    new MutationObserver(() => log.push(node.dataset.rideState!)).observe(node, { attributes: true, attributeFilter: ['data-ride-state'] });
    node.__rideStates = log;
  });
  await expect(hud.locator('[data-bus-follow-camera="on"]')).toBeVisible();
  // 车内小视图里真的画出了坐着的主角和宠物（整段 <svg> 在节点里，尺寸不为 0）
  await expect(hud.locator('.bus-cabin-player > svg')).toBeVisible();
  await expect(hud.locator('.bus-cabin-pet > svg')).toBeVisible();
  await expect
    .poll(async () => (await hud.innerText()).replace(/\s+/g, ' '), { timeout: scaledTimeout('UI_READY', 5_000), message: '上车后乘车卡上的下一站' })
    .toMatch(/Next: Supermarket/);
  await expect.poll(async () => (await readEconomy(page)).coins, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) }).toBe(before.coins - 3);
  const riding = await readEconomy(page);
  expect(riding.busRide?.status).toBe('aboard');
  expect(riding.busRide?.busId).toBe(busId);
  await shot(page, '06-aboard');

  // 到站：目的站到了，车停稳开门后自动安全下车（不需要孩子记得点「下车」）。
  // 魔法街 → 超市是一段真实的车程，按最长 2 分钟的观察窗口等（START_GATE 一类）
  await expect(page.locator(`${BUS}[data-bus-id="${busId}"][data-bus-stop="bus_market"][data-door-open="true"]`), '车没有在 2 分钟内开到超市站').toHaveAttribute('data-door-open', 'true', {
    timeout: scaledTimeout('START_GATE', 120_000),
  });
  // 停站 8 秒是真实时间语义（48 号 §12.2 的车辆数据：没人上下车停满 8 秒就关门、送客下车）：门开后要等满这一段，
  // 所以按定时事件的观察窗口等（基础值 20 秒 = 停站 8 秒 + 关门 + 结算）
  await expect(hud, '到目的站停满 8 秒后没有自动下车').toHaveAttribute('data-ride-state', 'none', { timeout: scaledTimeout('START_GATE', 20_000) });
  // 下车走的是服务端结算：乘车卡「在车上 → 下车结算 → 收起」，一步不少
  const states = await hud.evaluate((el) => ((el as HTMLElement & { __rideStates?: string[] }).__rideStates ?? []) as string[]);
  const path = states.filter((s, i) => i === 0 || s !== states[i - 1]);
  expect(path.slice(0, -2).every((s) => s === 'aboard'), `乘车卡的状态变化：${path.join(' → ')}`).toBe(true);
  expect(path.slice(-2), `乘车卡的状态变化：${path.join(' → ')}`).toEqual(['alighting', 'none']);
  // 人落在超市站的下车点（人行道上），车继续跑
  await waitPlayerStill(page);
  const me = await playerWorld(page);
  await shot(page, '07-after-ride');
  expect(Math.hypot(me.x - MAGIC.alight.x, me.y - MAGIC.alight.y), `下车后人在 (${me.x},${me.y})`).toBeLessThan(30);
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
      await page.waitForTimeout(1000);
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
