/**
 * 秘密小屋 V3 沉浸式交互与移动端适配 · 卧室 G1 门禁三端端到端验证（H01–H15）：
 * 1. Galaxy S10（760×360 自然横屏、720×320 / 740×340 浏览器栏档、360×760 竖屏自动逻辑横屏与旋转往返）；
 * 2. iPad Air（1180×820 横屏、820×1180 竖屏自动逻辑横屏）完整卧室交互、双床统一、衣柜/镜子、玩具箱 6 件上限、故事书/八音盒、独立窗帘与台灯、刷新持久化与英语语音核验；
 * 3. PC 多视口（1815×832、1366×768、1920×1080、1024×600）全出血铺满、布置/找人/存钱罐/星光手机与其他场景零回归。
 *
 * 注：本用例在 Chromium/Chrome 真实浏览器中通过 `hasTouch: true, isMobile: true` 模拟触控与视口，
 * 真机（Galaxy S10 + Samsung Internet / 实体 iPad）仍按文档 35 §9.3 待人工真机实测。
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import {
  closeAllDialogs,
  createCharacter,
  expect,
  expectHealthyPage,
  expectInvariant,
  goHomeZone,
  gotoScene,
  reloadAndContinue,
  openApp,
  outfitOf,
  ownedItemsOf,
  readSave,
  roomOfSave,
  saveUntil,
  test,
  until,
  tapHomeProp,
  tapWhenClear,
  waitForHomeCameraSettled,
  waitForViewport,
} from '../helpers';

const SHOT_DIR = process.env.HOME_V3_SHOT_DIR ?? '';
if (SHOT_DIR) mkdirSync(SHOT_DIR, { recursive: true });

async function takeShot(page: Page, info: { outputPath: (n: string) => string }, name: string): Promise<void> {
  await expectHealthyPage(page);
  const outPath = SHOT_DIR ? join(SHOT_DIR, `${name}.png`) : info.outputPath(`${name}.png`);
  await page.screenshot({ path: outPath, animations: 'disabled' });
}

async function expectFullBleedNoScroll(page: Page): Promise<{ ratio: number; overflowX: number; overflowY: number }> {
  const m = await page.evaluate(() => {
    const svg = document.querySelector<SVGSVGElement>('.room-stage .room-svg');
    const stage = document.querySelector<HTMLElement>('.room-stage');
    const svgRect = svg?.getBoundingClientRect();
    const stageRect = stage?.getBoundingClientRect();
    const stageArea = stageRect ? stageRect.width * stageRect.height : 0;
    const svgArea = svgRect ? svgRect.width * svgRect.height : 0;
    return {
      ratio: stageArea > 0 ? svgArea / stageArea : 0,
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      overflowY: document.documentElement.scrollHeight - window.innerHeight,
    };
  });
  expect(m.overflowX).toBeLessThanOrEqual(2);
  expect(m.overflowY).toBeLessThanOrEqual(2);
  expect(m.ratio).toBeGreaterThanOrEqual(0.85);
  return m;
}

/** 切到卧室并等平滑镜头停稳 */
async function goBedroom(page: Page): Promise<void> {
  await goHomeZone(page, 'bedroom');
}

/**
 * 主角站在同一张床头柜前时，身子会挡住柜上的另一件小物品。先点它旁边一块点得到的空地，等主角走开：
 * 从物品的世界坐标朝外找第一个干净的地面点（避开家具、小物品、人物和宠物）。
 */
async function stepOffFloor(page: Page, selector: string): Promise<void> {
  const player = page.locator('.room-editor [data-entity="player"]').first();
  const before = await player.getAttribute('transform');
  const spot = await page.evaluate((sel) => {
    const svg = document.querySelector<SVGSVGElement>('.room-stage .room-svg');
    const node = document.querySelector(sel);
    const ctm = svg?.getScreenCTM();
    if (!svg || !node || !ctm) return null;
    // 物品的世界外框（人物的身位框从脚点往上伸约 98、左右各 24）：站到框外才算真的让开
    const r = node.getBoundingClientRect();
    const inv = ctm.inverse();
    const a = new DOMPoint(r.left, r.top).matrixTransform(inv);
    const b = new DOMPoint(r.right, r.bottom).matrixTransform(inv);
    const minX = Math.min(a.x, b.x), maxX = Math.max(a.x, b.x), minY = Math.min(a.y, b.y), maxY = Math.max(a.y, b.y);
    const midY = (minY + maxY) / 2;
    const candidates = [
      [maxX + 64, midY + 8], [maxX + 64, maxY + 30], [minX - 64, midY + 8], [minX - 64, maxY + 30],
      [(minX + maxX) / 2, maxY + 104], [maxX + 110, midY + 30], [minX - 110, midY + 30], [maxX + 64, maxY - 4],
    ];
    for (const [x, y] of candidates) {
      const p = new DOMPoint(x, y).matrixTransform(ctm);
      const hit = document.elementFromPoint(p.x, p.y);
      if (!hit || !hit.closest('.room-svg')) continue;
      if (hit.closest('[data-home-prop],[data-scene-item],[data-entity],[data-character],[data-id],[data-npc-id],[data-dest-ring]')) continue;
      return { x: p.x, y: p.y };
    }
    return null;
  }, selector);
  if (!spot) throw new Error(`${selector} 旁边找不到可以站开的空地`);
  await page.mouse.click(spot.x, spot.y);
  await expect.poll(() => player.getAttribute('transform'), { timeout: scaledTimeout('ACTOR_ARRIVED', 10_000), message: '点空地以后主角没有走开' }).not.toBe(before);
  await expect(page.locator('[data-dest-ring="1"]')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED') });
  await expect(page.locator('[data-entity="player"].is-walking')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED') });
}

test.describe('Galaxy S10 移动端沉浸全出血与自动逻辑横屏（H01–H04, H10） @frozen-device', () => {
  test.use({
    viewport: { width: 760, height: 360 },
    hasTouch: true,
    isMobile: true,
  });

  test('H01–H04 & H10: S10 横屏/紧凑栏/竖屏90°自动横屏、逆坐标误差<=2px、触控命中、旋转不重挂载与拖中取消', async ({ page }, info) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓S10' });
    await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('UI_READY', 15_000) });
    await expect(page.locator('html')).toHaveAttribute('data-home-landscape', 'natural');
    await expect(page.locator('html')).toHaveAttribute('data-home-compact', 'true');
    await expect(page.locator('.orientation-guard')).toBeHidden();

    // 切到卧室并核对全出血无滚动条
    await goBedroom(page);
    await expectFullBleedNoScroll(page);
    await expect(page.locator('[data-open-wallet="true"]')).toBeVisible();
    await expect(page.locator('[data-parent-gear="true"]')).toBeVisible();
    await expect(page.locator('[data-bedroom-lamp="true"]')).toBeVisible();
    await takeShot(page, info, '01-s10-landscape-760x360-bedroom');

    // H04: 模拟浏览器地址栏/底栏压缩后的 720×320 与 740×340 紧凑视口
    for (const [w, h] of [
      [720, 320],
      [740, 340],
    ] as const) {
      await page.setViewportSize({ width: w, height: h });
      await waitForViewport(page, w, h);
      await expectFullBleedNoScroll(page);
    }
    await takeShot(page, info, '02-s10-compact-740x340');

    // 标记当前 room-editor 实例用于 H03 校验：旋转不得销毁/重挂载房间！
    await page.evaluate(() => {
      const el = document.querySelector('.room-editor.is-live-home');
      if (el) (el as unknown as Record<string, string>).__v3InstanceMarker = 'alive-v3';
    });

    // H01/H02: 切到 360×760 竖屏 → 自动启用 90° 逻辑横屏（logicalW=760 >= logicalH=360），绝不弹竖屏遮罩
    await page.setViewportSize({ width: 360, height: 760 });
    await waitForViewport(page, 360, 760);
    await expect(page.locator('html')).toHaveAttribute('data-home-landscape', 'rotated');
    await expect(page.locator('.orientation-guard')).toBeHidden();
    await expect(page.locator('.home-orientation-tip')).toBeVisible();

    const rotMetrics = await page.evaluate(() => {
      const app = document.querySelector<HTMLElement>('#app')!;
      const appStyle = getComputedStyle(app);
      const svg = document.querySelector<SVGSVGElement>('.room-stage .room-svg')!;
      const ctm = svg.getScreenCTM();
      const inv = ctm ? ctm.inverse() : null;
      const rect = svg.getBoundingClientRect();
      const vb = svg.viewBox.baseVal;
      const samples: Array<[number, number]> = [
        [rect.left + rect.width * 0.15, rect.top + rect.height * 0.15],
        [rect.left + rect.width * 0.85, rect.top + rect.height * 0.15],
        [rect.left + rect.width * 0.15, rect.top + rect.height * 0.85],
        [rect.left + rect.width * 0.85, rect.top + rect.height * 0.85],
        [rect.left + rect.width * 0.5, rect.top + rect.height * 0.5],
      ];
      let maxRoundTripErr = 0;
      if (ctm && inv) {
        for (const [cx, cy] of samples) {
          const p = svg.createSVGPoint();
          p.x = cx;
          p.y = cy;
          const world = p.matrixTransform(inv);
          const back = world.matrixTransform(ctm);
          const err = Math.hypot(back.x - cx, back.y - cy);
          if (err > maxRoundTripErr) maxRoundTripErr = err;
        }
      }
      return {
        logicalW: parseFloat(appStyle.width),
        logicalH: parseFloat(appStyle.height),
        viewW: vb.width,
        viewH: vb.height,
        hasCtm: Boolean(ctm && inv),
        maxRoundTripErr,
      };
    });
    expect(rotMetrics.logicalW).toBeGreaterThanOrEqual(rotMetrics.logicalH);
    expect(rotMetrics.logicalW).toBeCloseTo(760, 0);
    expect(rotMetrics.logicalH).toBeCloseTo(360, 0);
    expect(rotMetrics.hasCtm).toBe(true);
    expect(rotMetrics.maxRoundTripErr).toBeLessThanOrEqual(2);
    await takeShot(page, info, '03-s10-portrait-360x760-rotated');

    // H02: 在 90° 旋转态下用真实触控坐标点击卧室床头灯 → 验证精准命中并点亮台灯
    // 房间在走动 / 重绘时 <g> 会整个换掉：boundingBox 一次性取可能拿到 null（2026-12-19 第 7 轮并发下玩具箱那次），用 until 重取
    const lampBox = await until(() => page.locator('[data-bedroom-lamp="true"]').boundingBox(), '床头灯的框没有出来');
    expect(lampBox).toBeTruthy();
    await page.touchscreen.tap(lampBox.x + lampBox.width / 2, lampBox.y + lampBox.height / 2);
    await expect(page.locator('[data-bedroom-lamp="true"]')).toHaveAttribute('data-light-on', 'true');

    // H03: 旋转回 760×360 再旋回 360×760：房间实例未重挂载、台灯状态完好保留
    await page.setViewportSize({ width: 760, height: 360 });
    await waitForViewport(page, 760, 360);
    await expect(page.locator('html')).toHaveAttribute('data-home-landscape', 'natural');
    const stillAlive = await page.evaluate(() => {
      const el = document.querySelector('.room-editor.is-live-home');
      return (el as unknown as Record<string, string> | null)?.__v3InstanceMarker;
    });
    expect(stillAlive).toBe('alive-v3');
    await expect(page.locator('[data-bedroom-lamp="true"]')).toHaveAttribute('data-light-on', 'true');

    // H10: 拖起毛绒熊中途触发 pointercancel，验证幽灵层完全清理且毛绒熊不丢失
    const teddyBox = await until(() => page.locator('[data-scene-item="bi_teddy_1"]').boundingBox(), '毛绒熊的框没有出来');
    expect(teddyBox).toBeTruthy();
    await page.mouse.move(teddyBox.x + teddyBox.width / 2, teddyBox.y + teddyBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(teddyBox.x + teddyBox.width / 2 + 45, teddyBox.y + teddyBox.height / 2 - 20, { steps: 4 });
    await page.evaluate(() => {
      window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, bubbles: true }));
    });
    await page.mouse.up();
    // pointercancel 时幽灵层就同步销毁了：直接等它不在，不固定等 150 毫秒
    await expect(page.locator('.home-drag-ghost.is-active')).toHaveCount(0);
    await expect(page.locator('[data-scene-item="bi_teddy_1"]')).toBeVisible();
  });
});

test.describe('iPad Air 完整卧室 V3 互动闭环、持久化与语音验证（H05–H13）', () => {
  test.use({
    viewport: { width: 1180, height: 820 },
    hasTouch: true,
    // H13 核对的是「卧室的语音片段确实走了网络、没有 404」：声音包快速缓存不发这些请求，这条用例要用浏览器真实的缓存
    fastVoicePack: false,
  });

  test('H05–H13: 卧室手势互斥、双床、衣柜镜子、玩具箱6件上限、绘本/八音盒、独立窗帘台灯、刷新持久与语音', async ({ page }, info) => {
    const voiceHits: string[] = [];
    const voiceErrors: string[] = [];
    page.on('response', (res) => {
      if (res.url().includes('/assets/audio/voice/')) {
        if (res.status() >= 400) voiceErrors.push(`${res.status()} ${res.url()}`);
        else voiceHits.push(res.url());
      }
    });

    await openApp(page);
    await createCharacter(page, { nickname: '小莓Pad' });
    await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('UI_READY', 15_000) });
    await expectFullBleedNoScroll(page);

    // 切到卧室
    await goBedroom(page);
    await expect(page.locator('[data-home-prop="bedroom_bed"]')).toBeVisible();
    await expect(page.locator('[data-home-prop="wardrobe"]')).toBeVisible();
    await expect(page.locator('[data-bedroom-toybox="true"]')).toBeVisible();

    // H05: 拖拽蓝色皮球不触发镜头平移；拖空白地板才平移镜头
    const readViewBoxX = async () =>
      page.evaluate(() => document.querySelector<SVGSVGElement>('.room-stage .room-svg')!.viewBox.baseVal.x);
    // HUD 分区标题先于镜头更新。等镜头停稳（viewBox 连续几帧不变）再取皮球实际命中位置。
    await waitForHomeCameraSettled(page);
    const camBeforeBall = await readViewBoxX();
    const ball = page.locator('[data-scene-item="bi_ball_1"]');
    await expect(ball).toBeInViewport();
    const ballBox = await until(() => ball.boundingBox(), '蓝色皮球的框没有出来');
    const point = { x: ballBox.x + ballBox.width / 2, y: ballBox.y + ballBox.height / 2 };
    const hit = await page.evaluate(({ x, y }) =>
      document.elementFromPoint(x, y)?.closest('[data-scene-item]')?.getAttribute('data-scene-item'), point);
    expect(hit, '拖拽起点必须命中蓝色皮球').toBe('bi_ball_1');
    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await page.mouse.move(point.x + 55, point.y - 12, { steps: 6 });
    await page.mouse.up();
    // 拖拽松手后在真实帧窗口内确认镜头未漂移
    await expectInvariant(
      page,
      async () => {
        expect(Math.abs((await readViewBoxX()) - camBeforeBall)).toBeLessThan(6);
      },
      { durationMs: 180 },
    );
    const camAfterBall = await readViewBoxX();

    // 拖空白顶部区域（非物品）验证镜头平滑移动
    const svgBox = await until(() => page.locator('.room-stage .room-svg').boundingBox(), '房间画布的框没有出来');
    await page.mouse.move(svgBox.x + svgBox.width * 0.65, svgBox.y + svgBox.height * 0.35);
    await page.mouse.down();
    await page.mouse.move(svgBox.x + svgBox.width * 0.35, svgBox.y + svgBox.height * 0.35, { steps: 8 });
    await page.mouse.up();
    await waitForHomeCameraSettled(page);
    const camAfterPan = await readViewBoxX();
    expect(Math.abs(camAfterPan - camAfterBall)).toBeGreaterThan(35);

    // 回到卧室并等待跨房真实取放动作链全部完成（不再瞬移）
    await goBedroom(page);
    await expect(page.locator('[data-dest-ring="1"]')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED') });
    await expect(page.locator('[data-scene-item="bi_ball_1"].is-in-hand')).toHaveCount(0);

    // H07: 双床统一（内置卧室床 + 客厅摆放床 f_bed）与被子/枕头独立交互
    // 先拍拍空床枕头，再掀开/盖好空床被子，最后点床头让主角走上床睡觉并验证起床
    const bedroomPillow = page.locator('[data-bed-pillow="true"][data-bed-id="bedroom_bed"]');
    const bedroomQuilt = page.locator('[data-bed-quilt="true"][data-bed-id="bedroom_bed"]');
    await bedroomPillow.dispatchEvent('click');
    await expect(bedroomPillow).toHaveAttribute('data-pillow-side', 'right');
    await bedroomQuilt.dispatchEvent('click');
    await expect(bedroomQuilt).toHaveAttribute('data-blanket-on', 'false');
    await bedroomQuilt.dispatchEvent('click');
    await expect(bedroomQuilt).toHaveAttribute('data-blanket-on', 'true');
    // 点床头板让主角走上卧室大床睡觉并盖上被子。
    // 先等上一步（拍枕头、掀被子、盖被子各要走过去）走完：脚下还有目的地高亮圈就发下一个意图，上一步会被顶掉。
    await expect(page.locator('[data-dest-ring="1"]')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED') });
    await tapWhenClear(page, page.locator('[data-home-prop="bedroom_bed"]'), { position: { x: 42, y: 18 } });
    await expect(page.locator('.bed-quilt-overlay[data-bed-quilt="true"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
    await takeShot(page, info, '04-ipad-bedroom-sleep-blanket');
    // 再点床头板让主角在卧室床旁醒来起床
    await tapWhenClear(page, page.locator('[data-home-prop="bedroom_bed"]'), { position: { x: 42, y: 18 } });
    await expect(page.locator('.bed-quilt-overlay')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED') });

    // 53 号新档的小床在收纳箱中。从真实抽屉取出，放到玄关空地后保留双床交互断言。
    await page.locator('.stage-orb.orb-arrange').tap();
    const drawer = page.locator('.room-drawer.is-open');
    await drawer.locator('[data-arrange-zone="entryway"]').tap();
    await waitForHomeCameraSettled(page);
    await drawer.getByRole('button', { name: /拿起草莓小床/ }).tap();
    await expect(drawer.getByRole('button', { name: /Place|放下/ })).toBeVisible();
    // 玄关 (19,3) 的 2×3 小床，以落地中心为触点，避开门槛与手册边台。
    const drop = await page.locator('.room-stage .room-svg').evaluate(node => {
      const { x, y } = new DOMPoint(800, 300).matrixTransform((node as SVGSVGElement).getScreenCTM()!);
      return { x, y };
    });
    await page.touchscreen.tap(drop.x, drop.y);
    await expect(page.locator('[data-id="f_bed"]')).toBeVisible();
    await drawer.getByRole('button', { name: /Done|完成布置/ }).tap();
    await goHomeZone(page, 'entryway');
    await waitForHomeCameraSettled(page);
    await tapWhenClear(page, page.locator('[data-id="f_bed"]'));
    await expect(page.locator('[data-dest-ring="1"]')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED') });
    await tapWhenClear(page, page.locator('[data-id="f_bed"]'));
    await expect(page.locator('[data-dest-ring="1"]')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED') });

    // 回到卧室并等待跨房真实取放动作链全部完成（不再瞬移）
    await goBedroom(page);
    await expect(page.locator('[data-dest-ring="1"]')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED') });
    await expect(page.locator('[data-scene-item="bi_ball_1"].is-in-hand')).toHaveCount(0);

    // H08: 场景内衣柜打开（Doc 37 统一收口到 EntityInteractionPanel）→ 穿已拥有裙子/鞋子 → 镜子同步更新 → 备用衣橱弹窗仍可用
    const beforeDress = (await readSave(page))!;
    const ownedBefore = ownedItemsOf(beforeDress);
    const wornItems = Object.values(outfitOf(beforeDress));
    await tapHomeProp(page, 'wardrobe');
    await expect(page.locator('[data-home-prop="wardrobe"][data-wardrobe-open="true"]')).toBeVisible();
    await expect(page.locator('[data-entity-panel="true"] [data-bw-item]').first()).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
    await expect(page.locator('[data-wardrobe-modal="true"]')).toHaveCount(0);
    await takeShot(page, info, '05-ipad-bedroom-open-wardrobe');

    // 当前衣柜先预览，再显式确认穿上。
    const wardrobePanel = page.locator('[data-entity-panel="true"][data-target-id="builtin:wardrobe"]');
    const itemIds = await wardrobePanel.locator('[data-bw-item]').evaluateAll((cards) =>
      cards.map((card) => card.getAttribute('data-bw-item') ?? ''));
    const targetItemId = itemIds.find((id) => ownedBefore.includes(id) && !wornItems.includes(id));
    expect(targetItemId, '衣柜要有一件已拥有且未穿的衣物').toBeDefined();
    await wardrobePanel.locator(`[data-bw-item="${targetItemId}"]`).click();
    await wardrobePanel.locator('[data-oam-item-submenu] button', {hasText:/Wear/}).click();
    const saveAfterDress = await saveUntil(page, (save) => Object.values(outfitOf(save)).includes(targetItemId!));
    expect(ownedItemsOf(saveAfterDress)).toHaveLength(ownedBefore.length);

    // 穿好以后快捷衣柜面板还开着，正好盖住旁边的穿衣镜：先像孩子那样把它收起来（Esc），再去照镜子
    await page.keyboard.press('Escape');
    await expect(wardrobePanel).toBeHidden({ timeout: scaledTimeout('UI_READY', 8_000) });
    // 点击照镜子（主角要走过去：等脚下没有目的地圈）
    await tapHomeProp(page, 'mirror');
    await expect(page.locator('[data-dest-ring="1"]')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED') });
    // 若衣柜门开着先合上再打开（点击柜门顶部避免命中前景主角），唤出含 More 入口的统一衣柜面板，校验备用完整衣橱弹窗仍可用
    if ((await page.locator('[data-home-prop="wardrobe"]').getAttribute('data-wardrobe-open')) === 'true') {
      await tapWhenClear(page, page.locator('[data-home-prop="wardrobe"]'), { position: { x: 24, y: 18 } });
      await expect(page.locator('[data-dest-ring="1"]')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED') });
    }
    await tapWhenClear(page, page.locator('[data-home-prop="wardrobe"]'), { position: { x: 24, y: 18 } });
    await expect(page.locator('[data-entity-panel="true"] [data-oam-more="true"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 6_000) });
    await page.locator('[data-entity-panel="true"] [data-oam-more="true"]').click();
    await expect(page.locator('[data-wardrobe-modal="true"]')).toBeVisible();
    await closeAllDialogs(page);
    await expect(page.locator('[data-entity-panel="true"]')).toBeHidden();

    // H06 & H09: 玩具箱收纳至 6/6 后第 7 件明确拒绝且不丢物 + 故事书翻页 + 八音盒开关
    // 先测试故事书轻浮卡与翻页
    await tapWhenClear(page, page.locator('[data-scene-item="bi_book_1"]'));
    await expect(page.locator('[data-bedroom-story-card="true"]')).toBeVisible();
    await page.locator('[data-story-next="true"]').click();
    await page.locator('[data-story-close="true"]').click();
    await expect(page.locator('[data-bedroom-story-card="true"]')).toBeHidden();

    // 测试八音盒点击播放与停止：点击会触发走近床头柜再开关音乐（approachAndPerform），并弹出可重播的 .world-bubble[data-bubble-tag="music"]。
    // 第一次点完后主角停在床头柜站位，身位热区（-24,-98,48x102）会盖住柜上的八音盒；不靠固定毫秒等待，而是等真实业务反馈：
    // 播放气泡文案 + 存档 state.playing 确认已开始播放，第二次点前再 stepOffFloor 让主角走开停稳，再确认确实停止。
    const musicBoxItem = page.locator('[data-scene-item="bi_music_1"]');
    const musicBubble = page.locator('.world-bubble[data-bubble-tag="music"]');
    const musicSavedPlaying = (s: NonNullable<Awaited<ReturnType<typeof readSave>>>): boolean =>
      (((roomOfSave(s, 'home') as Record<string, unknown>).sceneItems ?? []) as Array<{ instanceId: string; state?: { playing?: unknown } }>)
        .find((it) => it.instanceId === 'bi_music_1')?.state?.playing === true;
    await stepOffFloor(page, '[data-scene-item="bi_music_1"]');
    await tapWhenClear(page, musicBoxItem);
    await expect(musicBubble).toContainText('八音盒唱起温柔的儿歌啦！', { timeout: scaledTimeout('ACTOR_ARRIVED') });
    await saveUntil(page, (s) => musicSavedPlaying(s), '八音盒播放状态没有写入存档');

    // 播放已确认，但主角已走回床头柜前挡住八音盒：先让开遮挡再点第二下停止
    await stepOffFloor(page, '[data-scene-item="bi_music_1"]');
    await tapWhenClear(page, musicBoxItem);
    await expect(musicBubble).toContainText('八音盒休息啦～', { timeout: scaledTimeout('ACTOR_ARRIVED') });
    await saveUntil(page, (s) => !musicSavedPlaying(s), '八音盒停止状态没有写入存档');

    // 打开玩具箱（Doc 37 统一收口到 EntityInteractionPanel），先拿出 1 块再放回，随后装满到 6/6
    // 每一步都等存档（saveUntil：SAVE_LOCAL，30 秒 × 机器倍率），不看页面上的「拿在手里」标记：物品一交出去
    // （还在飞向箱子的路上、人还在走）这个标记就没了，存档里它却还在手里。这时就发下一个意图，上一步会被新的意图顶掉，
    // 手里的东西被放在脚下的地板上。开发机上快，多半撞不上；测试机上慢，2026-12-09 起这条一直只装到 5 件。
    type Placed = { instanceId: string; location: { kind: string; owner?: { id: string } } };
    type Save = NonNullable<Awaited<ReturnType<typeof readSave>>>;
    const sceneItemsOf = (save: Save): Placed[] => ((roomOfSave(save, 'home') as Record<string, unknown>).sceneItems ?? []) as Placed[];
    const isWhere = (save: Save, id: string, kind: 'hand' | 'container') => sceneItemsOf(save).find((it) => it.instanceId === id)?.location.kind === kind;
    await tapWhenClear(page, page.locator('[data-bedroom-toybox="true"]'));
    // 点玩具箱之后主角要先走过去，面板才打开：按「走到目标」那一类等
    await expect(page.locator('[data-entity-panel="true"][data-target-id="builtin:bedroom_toybox"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 6_000) });
    await page.locator('[data-toybox-take="bi_block_3"]').click();
    await saveUntil(page, (s) => isWhere(s, 'bi_block_3', 'hand'), '蓝色积木没有拿到手里');
    await expect(page.locator('[data-scene-item="bi_block_3"].is-in-hand')).toBeVisible({ timeout: scaledTimeout('UI_READY', 6_000) });
    await page.locator('[data-bedroom-toybox="true"]').dispatchEvent('click');
    await saveUntil(page, (s) => isWhere(s, 'bi_block_3', 'container'), '蓝色积木没有放回玩具箱');

    // 再把箱外 4 件（teddy, ball, block_1, block_2）真实走近拿起并放入箱内达到 6/6
    for (const id of ['bi_teddy_1', 'bi_ball_1', 'bi_block_1', 'bi_block_2']) {
      await page.locator(`[data-scene-item="${id}"]`).dispatchEvent('click');
      await saveUntil(page, (s) => isWhere(s, id, 'hand'), `${id} 没有拿到手里`);
      await expect(page.locator(`[data-scene-item="${id}"].is-in-hand`)).toBeVisible({ timeout: scaledTimeout('UI_READY', 6_000) });
      await page.locator('[data-bedroom-toybox="true"]').dispatchEvent('click');
      await saveUntil(page, (s) => isWhere(s, id, 'container'), `${id} 没有放进玩具箱`);
      await expect(page.locator(`[data-scene-item="${id}"].is-in-hand`)).toHaveCount(0, { timeout: scaledTimeout('UI_READY', 6_000) });
    }
    await saveUntil(page, (s) => sceneItemsOf(s).filter((it) => it.location.kind === 'container').length === 6, '玩具箱没有装到 6 件');

    // 尝试放入第 7 件（bi_music_1）→ 被拒绝，箱内仍严格 6 件，且总物品数仍 8 件不丢物
    // 八音盒点击是「开关音乐」而非拿起（pickedItemId 不会指向它），先点它反而会把主角叫回床头柜前挡死拖动起点：
    // 这里只点柜旁空地让主角（跟随的宠物也随之离开箱口）走开停稳，再从八音盒真实热区按下拖动到玩具箱。
    // 投放命中容器锚点（48u 容差）不受箱盖开合影响，满箱预检在松手时直接拒绝（无需走近/飞行），断言真实拒绝气泡与最终落点。
    await stepOffFloor(page, '[data-scene-item="bi_music_1"]');
    const musicStart = await until(async () => {
      const box = await musicBoxItem.boundingBox();
      if (!box) return undefined;
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      const hitMusic = await page.evaluate((pt) =>
        Boolean(document.elementFromPoint(pt.x, pt.y)?.closest('[data-scene-item="bi_music_1"]')), { x, y });
      return hitMusic ? { x, y } : undefined;
    }, '八音盒拖动起点一直被主角或气泡挡着', scaledTimeout('ACTOR_ARRIVED'));
    const toyboxBox = await until(() => page.locator('[data-bedroom-toybox="true"]').boundingBox(), '玩具箱的框没有出来');
    await page.mouse.move(musicStart.x, musicStart.y);
    await page.mouse.down();
    await page.mouse.move(toyboxBox.x + toyboxBox.width / 2, toyboxBox.y + toyboxBox.height / 2, { steps: 6 });
    await page.mouse.up();

    // 真实满箱拒绝反馈（drop-reject 气泡「箱子装满啦」，非满箱拒绝或拖到别处都不会出现这句），再核对满箱与物品守恒
    const fullBox = page.locator('.world-bubble[data-bubble-tag="drop-reject"]');
    await expect(fullBox).toContainText('箱子装满啦', { timeout: scaledTimeout('UI_READY') });
    // 结束满箱拒绝反馈后再发下一次点击，避开拖放结束时的防误触窗口。
    await expect(fullBox).toBeHidden({ timeout: scaledTimeout('UI_READY') });
    const afterFull = (await readSave(page))!;
    const allItems = ((roomOfSave(afterFull, 'home') as Record<string, unknown>).sceneItems ?? []) as Array<{ instanceId: string; location: { kind: string } }>;
    expect(allItems).toHaveLength(8);
    expect(allItems.filter((it) => it.location.kind === 'container')).toHaveLength(6);
    expect(allItems.find((it) => it.instanceId === 'bi_music_1')?.location.kind).toBe('anchor');

    // H11: 卧室独立窗帘 & 台灯（键盘 Enter 也能触发）→ 客厅窗帘不受影响
    await tapWhenClear(page, page.locator('[data-curtains="bedroom"]'));
    await expect(page.locator('[data-curtains="bedroom"][data-open="false"]')).toBeVisible();
    await expect(page.locator('[data-curtains="1"][data-open="true"]')).toHaveCount(1);

    await page.locator('[data-bedroom-lamp="true"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-bedroom-lamp="true"]')).toHaveAttribute('data-light-on', 'true');
    await takeShot(page, info, '06-ipad-bedroom-curtain-lamp-toybox');

    // H12: 刷新页面后卧室窗帘、台灯、玩具箱 6 件与换装全部持久保留
    await saveUntil(page, (s) => {
      const zs = (roomOfSave(s, 'home') as Record<string, unknown>).zoneStates as Record<string, Record<string, unknown>> | undefined;
      return zs?.bedroom?.curtainsOpen === false && zs?.bedroom?.lightOn === true && zs?.living?.curtainsOpen === true;
    });
    await reloadAndContinue(page, '.room-editor.is-live-home');
    await goBedroom(page);
    await expect(page.locator('[data-curtains="bedroom"][data-open="false"]')).toBeVisible();
    await expect(page.locator('[data-bedroom-lamp="true"]')).toHaveAttribute('data-light-on', 'true');
    await expect(page.locator('[data-curtains="1"][data-open="true"]')).toHaveCount(1);
    const reloadedSave = (await readSave(page))!;
    const reloadedItems = ((roomOfSave(reloadedSave, 'home') as Record<string, unknown>).sceneItems ?? []) as Array<{ location: { kind: string } }>;
    expect(reloadedItems.filter((it) => it.location.kind === 'container')).toHaveLength(6);

    // iPad 竖屏 820×1180 自动逻辑横屏截图
    await page.setViewportSize({ width: 820, height: 1180 });
    await waitForViewport(page, 820, 1180);
    await expect(page.locator('html')).toHaveAttribute('data-home-landscape', 'rotated');
    await expect(page.locator('.orientation-guard')).toBeHidden();
    await takeShot(page, info, '07-ipad-portrait-820x1180-rotated');
    await page.setViewportSize({ width: 1180, height: 820 });
    await waitForViewport(page, 1180, 820);

    // H13: 确认语音请求无 404 且触发了卧室新语音片段
    expect(voiceErrors).toEqual([]);
    expect(voiceHits.some((u) => /\/bd-[a-z0-9-]+\.mp3/.test(u))).toBe(true);
  });
});

test.describe('PC 多视口全出血与其他场景零回归（H14–H15） @frozen-device', () => {
  test.use({
    viewport: { width: 1815, height: 832 },
  });

  test('H14–H15: PC 1815×832/1366×768/1920×1080/1024×600 全出血、核心控件及其他场景与竖屏守卫正常', async ({ page }, info) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓PC' });
    await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('UI_READY', 15_000) });
    await goBedroom(page);

    for (const [w, h, shotName] of [
      [1815, 832, '08-pc-1815x832-bedroom'],
      [1366, 768, '09-pc-1366x768-bedroom'],
      [1920, 1080, ''],
      [1024, 600, ''],
    ] as const) {
      await page.setViewportSize({ width: w, height: h });
      await waitForViewport(page, w, h);
      await expectFullBleedNoScroll(page);
      if (shotName) await takeShot(page, info, shotName);
    }

    await page.setViewportSize({ width: 1366, height: 768 });
    await waitForViewport(page, 1366, 768);

    // 布置模式、Find Me、存钱罐、星光手机正常
    await page.locator('.stage-orb.orb-arrange').click();
    await expect(page.locator('.room-drawer.is-open')).toBeVisible();
    await page.locator('.room-drawer').getByRole('button', { name: /Done|完成布置/ }).click();
    await expect(page.locator('.room-drawer.is-open')).toHaveCount(0);

    await goHomeZone(page, 'bathroom');
    const offInd = page.locator('[data-offscreen-player="true"]');
    if (await offInd.isVisible()) {
      await offInd.click();
      await waitForHomeCameraSettled(page);
    }

    await page.locator('[data-open-wallet="true"]').click();
    await expect(page.locator('[data-wallet-panel="true"]')).toBeVisible();
    await closeAllDialogs(page);

    await page.locator('[data-open-phone="true"]').click();
    await expect(page.locator('[data-star-phone-modal="true"]')).toBeVisible();
    await closeAllDialogs(page);

    // H15: 其他核心场景正常且非小屋场景仍保留竖屏守卫
    await gotoScene(page, 'town');
    await expect(page.locator('#app[data-game-scene="town"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
    await gotoScene(page, 'bakery');
    await expect(page.locator('[data-shop-stage="bakery"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
    await page.setViewportSize({ width: 360, height: 760 });
    await expect(page.locator('.orientation-guard')).toBeVisible();
    await page.setViewportSize({ width: 1366, height: 768 });
    await expect(page.locator('.orientation-guard')).toBeHidden();

    await gotoScene(page, 'supermarket');
    await expect(page.locator('[data-market-scene="v3"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
    await gotoScene(page, 'parent');
    await expect(page.locator('#app[data-game-scene="parent"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
  });
});
