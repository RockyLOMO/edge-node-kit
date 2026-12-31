/**
 * 48 号：小镇里用真实操作「走到某处」的端到端助手（点地面、拖镜头，不传送、不改状态）。
 * 进镇的位置在 (1840,1630)，镜头一屏只有约 520×360 个世界单位：远处的东西要先拖镜头才看得到，
 * 落点还必须真的点得到地面（点在树、居民、站牌上会弹出别的面板）。
 * 两层：底下是「拖镜头」（panTownBy）和「一口气走到某个世界坐标」（walkTownTo，可双击强跑）；
 * 上面是按去处写的走法——走到魔法街站牌（walkToMagicStreetStop，一步一落点）由它自己的用例用，
 * 走到某栋建筑门口见 portals.ts 的 sprintTownNearBuilding。
 */
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import type { Page } from '@playwright/test';
import { expect, waitAnimationFrames, waitForSceneCameraSettled } from '../helpers';
import { busStopAnchors48 } from '../../../src/core/scene/town/townProps';

/** 魔法街站（只有 1 路经过）：站牌的选择器和等候点（世界坐标） */
const magicPlatform = busStopAnchors48().find(s => s.id === 'bus_magic')!;
export const MAGIC = { sign: '[data-prop="bus_stop_magic"]', board: '[data-prop="bus_stop_magic_board"]', stopX: magicPlatform.wait.x, waitY: magicPlatform.wait.y };

export async function playerWorld(page: Page): Promise<{ x: number; y: number }> {
  const tf = await page.locator('[data-town-player="true"]').getAttribute('transform');
  const m = /translate\(\s*(-?[\d.]+)[ ,]+(-?[\d.]+)/.exec(tf ?? '');
  if (!m) throw new Error(`读不到主角的世界坐标：${tf}`);
  return { x: Number(m[1]), y: Number(m[2]) };
}

/**
 * 等主角停下来：世界坐标连续两次采样不变。
 * 横穿全镇的强跑要走一两分钟，这样的赶路传更长的上限。
 */
export async function waitPlayerStill(page: Page, timeoutMs: number = scaledTimeout('ACTOR_ARRIVED', 20_000)): Promise<void> {
  await expect
    .poll(
      async () => {
        const a = await playerWorld(page);
        await waitAnimationFrames(page, 6, 250);
        const b = await playerWorld(page);
        return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
      },
      { timeout: timeoutMs, message: '主角一直没有停下来' },
    )
    .toBeLessThan(0.5);
}

/** 小镇舞台（能拖、能点地面的那一块）的范围 */
async function stageBox(page: Page): Promise<Box> {
  const box = await page.locator('[data-town-stage="true"]').boundingBox();
  if (!box) throw new Error('读不到小镇舞台的范围');
  return box;
}

async function inViewport(page: Page, selector: string): Promise<boolean> {
  return page.locator(selector).first().evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.left < innerWidth && r.right > 0 && r.top > 64 && r.bottom < innerHeight - 8;
  });
}

/** 世界坐标 → 屏幕坐标（小镇 SVG 的 viewBox 和镜头变换都算在内） */
function worldToScreen(page: Page, x: number, y: number): Promise<{ x: number; y: number } | null> {
  return page.evaluate(
    ([wx, wy]) => {
      const svg = document.querySelector<SVGSVGElement>('.town-2d-svg');
      const ctm = svg?.getScreenCTM();
      if (!svg || !ctm) return null;
      const pt = svg.createSVGPoint();
      pt.x = wx;
      pt.y = wy;
      const s = pt.matrixTransform(ctm);
      return { x: s.x, y: s.y };
    },
    [x, y],
  );
}

/**
 * 这个屏幕点是不是「点得到地面」。和游戏自己的判断一致（town.ts 的 pointerup）：落点在小镇画面里，
 * 并且不在建筑、居民、景物热区、隐藏星星、动物和公交车身上；顶部状态栏和四角的分区按钮在画面之外，也算点不到。
 */
function isGround(page: Page, x: number, y: number): Promise<boolean> {
  return page.evaluate(
    ([px, py]) => {
      const el = document.elementFromPoint(px, py) as Element | null;
      if (!el?.closest('.town-2d-svg')) return false;
      return !el.closest('[data-town-building], [data-npc-id], .is-interactive, .town-2d-star, .town-animal, .town-bus, [data-prop]');
    },
    [x, y],
  );
}

/** 一次点地面之后等主角走完这一段：先等他动起来（也可能这一点就在脚下），再等他停下 */
async function walkSettled(page: Page, before: { x: number; y: number }): Promise<void> {
  await expect
    .poll(async () => Math.hypot((await playerWorld(page)).x - before.x, (await playerWorld(page)).y - before.y), { timeout: 1500 })
    .toBeGreaterThan(0.5)
    .catch(() => undefined);
  await waitPlayerStill(page);
}

/** 点得到地面的范围：避开顶部状态栏（112）和舞台四边（48） */
const STAGE_TOP = 112;
const STAGE_PAD = 48;
interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
interface Pt {
  x: number;
  y: number;
}
const insideStage = (box: Box, p: Pt): boolean =>
  p.x > box.x + STAGE_PAD && p.x < box.x + box.width - STAGE_PAD && p.y > box.y + STAGE_TOP && p.y < box.y + box.height - STAGE_PAD;

/** 拖镜头的起点候选（舞台内的比例位置）：中点常被路过的居民挡住，多试几个 */
const PAN_STARTS: ReadonlyArray<readonly [number, number]> = [
  [0.5, 0.55], [0.4, 0.6], [0.6, 0.5], [0.35, 0.5], [0.5, 0.4], [0.65, 0.65], [0.3, 0.3], [0.7, 0.3], [0.3, 0.7], [0.7, 0.7],
];

/**
 * 像真人那样拖一下镜头（画面跟着手指走）：从一处点得到地面的位置按下、拖过去、松手。
 * 从哪儿按下多试几个位置（中点常被路过的居民挡住）；画面里找不到能按下的地面就返回 false。
 */
async function dragTown(page: Page, box: Box, by: Pt): Promise<boolean> {
  for (const [fx, fy] of PAN_STARTS) {
    const from = { x: box.x + box.width * fx - by.x / 2, y: box.y + STAGE_TOP + (box.height - STAGE_TOP) * fy - by.y / 2 };
    const to = { x: from.x + by.x, y: from.y + by.y };
    if (!insideStage(box, from) || !insideStage(box, to) || !(await isGround(page, from.x, from.y))) continue;
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + by.x * 0.2, from.y + by.y * 0.2, { steps: 4 });
    await page.mouse.move(to.x, to.y, { steps: 12 });
    await page.mouse.up();
    return true;
  }
  return false;
}

/** 一次拖动的上限：九成的可用舞台宽 / 高（起点和终点都要落在舞台里） */
const panLimit = (box: Box): Pt => ({
  x: (box.width - STAGE_PAD * 2) * 0.9,
  y: (box.height - STAGE_TOP - STAGE_PAD * 2) * 0.9,
});

/**
 * 把镜头拖动 by（屏幕像素）：一次拖不远过半个舞台，更远就分几次，每次拖完等镜头停稳。
 * 按不下（画面里没有点得到的地面），或者镜头已经到了世界边界、拖了也不动，就停下来。
 */
export async function panTownBy(page: Page, box: Box, by: Pt): Promise<void> {
  const limit = panLimit(box);
  for (let attempt = 0; attempt < 8 && Math.hypot(by.x, by.y) >= 8; attempt += 1) {
    const step = { x: Math.max(-limit.x, Math.min(limit.x, by.x)), y: Math.max(-limit.y, Math.min(limit.y, by.y)) };
    const before = await page.locator('.town-2d-svg').getAttribute('data-camera-rect');
    if (!(await dragTown(page, box, step))) return;
    await waitForSceneCameraSettled(page, '.town-2d-svg', 'viewBox', { timeoutMs: 5_000 });
    if (await page.locator('.town-2d-svg').getAttribute('data-camera-rect') === before) return;
    by = { x: by.x - step.x, y: by.y - step.y };
  }
}

/**
 * 像真人那样先把画面拖一下：让主角落在画面中部偏「背离站牌」的一侧，朝站牌的方向留出画面。
 * 画面一屏只有约 520×360 个世界单位，不拖的话朝站牌方向往往已经出了屏幕，没有可点的地面。
 */
async function panForRoom(page: Page, box: Box, toward: Pt): Promise<void> {
  const me = await playerWorld(page);
  const s = await worldToScreen(page, me.x, me.y);
  if (!s) return;
  const want = {
    x: box.x + box.width * (0.5 - toward.x * 0.3),
    y: box.y + STAGE_TOP + (box.height - STAGE_TOP) * (0.5 - toward.y * 0.3),
  };
  const by = { x: want.x - s.x, y: want.y - s.y };
  if (Math.hypot(by.x, by.y) < 60) return;
  if (!(await dragTown(page, box, by))) return;
  await waitForSceneCameraSettled(page, '.town-2d-svg', 'viewBox', { timeoutMs: 5_000 });
}

/** 点地面的落点候选：朝站牌方向由远到近（世界单位），每个距离上先试正前方，再试两侧（绕开树、路灯、居民的热区） */
const TAP_REACH = [260, 200, 150, 100, 60] as const;
const TAP_ANGLES = [0, 25, -25, 50, -50, 80, -80] as const;

/** 一次点过去时落点候选（相对目标的世界单位偏移）：先目标本身，再在它四周由近到远，绕开门口的营业牌、路灯和站着的居民 */
const GROUND_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [0, 0], [0, 36], [-42, 0], [42, 0], [0, -22], [-42, 36], [42, 36], [-86, 0], [86, 0], [0, 78], [-86, 36], [86, 36], [0, -48],
];

/**
 * 真实操作，让主角一口气走到 target 附近（世界坐标）：镜头拖到能点到它的位置，点它附近的地面（sprint = 双击，
 * 49 号 §3 的强跑，适合横穿全镇的赶路），等主角停下。离目标不超过 arriveWithin 才算到了。
 * 点不到地面，或者主角停下时还离得远，都直接报错——不悄悄跳过，免得后面单点建筑时走不完那段路。
 */
export async function walkTownTo(
  page: Page,
  target: Pt,
  options: { arriveWithin?: number; sprint?: boolean; settleMs?: number } = {},
): Promise<void> {
  const arriveWithin = options.arriveWithin ?? 60;
  const box = await stageBox(page);
  const before = await playerWorld(page);
  if (Math.hypot(target.x - before.x, target.y - before.y) <= arriveWithin) return;
  // 镜头：目标落在舞台正中偏下——上方留着它的建筑，下方留一点余地给更靠外的落点
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const at = await worldToScreen(page, target.x, target.y);
    if (!at || insideStage(box, at)) break;
    await panTownBy(page, box, {
      x: box.x + box.width * 0.5 - at.x,
      y: box.y + STAGE_TOP + (box.height - STAGE_TOP) * 0.6 - at.y,
    });
  }
  let point: Pt | null = null;
  for (const [dx, dy] of GROUND_OFFSETS) {
    const candidate = await worldToScreen(page, target.x + dx, target.y + dy);
    if (!candidate || !insideStage(box, candidate) || !(await isGround(page, candidate.x, candidate.y))) continue;
    point = candidate;
    break;
  }
  if (!point) throw new Error(`小镇 (${target.x}, ${target.y}) 附近点不到地面：镜头拖不到位，或者一直被景物、居民挡着`);
  if (options.sprint) await page.mouse.dblclick(point.x, point.y, { delay: 60 });
  else await page.mouse.click(point.x, point.y);
  // 赶路途中会停下来让路：停下了但还离得远不算到（会接着走），连着几秒都不动才是没走到
  const deadline = Date.now() + (options.settleMs ?? scaledTimeout('ACTOR_ARRIVED', 20_000));
  let stoppedShortAt = 0;
  while (Date.now() < deadline) {
    await waitPlayerStill(page, deadline - Date.now());
    const at = await playerWorld(page);
    const left = Math.hypot(target.x - at.x, target.y - at.y);
    if (left <= arriveWithin) return;
    stoppedShortAt ||= Date.now();
    if (Date.now() - stoppedShortAt >= 5000) {
      throw new Error(`主角停在 (${at.x.toFixed(0)}, ${at.y.toFixed(0)})，离 (${target.x}, ${target.y}) 还有 ${left.toFixed(0)} 个单位`);
    }
    await waitAnimationFrames(page, 6, 300);
  }
  throw new Error(`主角一直没有走到 (${target.x}, ${target.y}) 附近`);
}

/**
 * 真实操作，让主角走到魔法街站牌附近，直到站牌完整地进入视口：进镇的位置在 (1840,1630)，站牌在西北 1380 个单位外。
 * 每一步先拖镜头留出朝站牌方向的画面，再朝站牌方向点一步远处的地面（落点必须是点得到地面的位置，点景物会弹出别的面板）。
 */
export async function walkToMagicStreetStop(page: Page): Promise<void> {
  const box = await stageBox(page);
  const trace: string[] = [];
  for (let step = 0; step < 20; step += 1) {
    if (await inViewport(page, MAGIC.sign)) {
      // 站牌入镜时可能仍站在行车带边缘，车辆会依法礼让，必须实际走到人行道候车。
      // Last-in-line is the pet's waiting spot. Choose a visible registered stand, leaving
      // the animal, the door and the alighting point alone even when a resident is waiting.
      let pavement = magicPlatform.wait;
      for (const stand of [magicPlatform.wait, magicPlatform.queue[0], magicPlatform.queue[1]]) {
        const point = await worldToScreen(page, stand.x, stand.y);
        if (!point || !insideStage(box, point) || !await isGround(page, point.x, point.y)) continue;
        pavement = stand;
        break;
      }
      await walkTownTo(page, pavement, { arriveWithin: 42 });
      const at = await playerWorld(page);
      if (at.y < MAGIC.waitY - 18) {
        const curb = await worldToScreen(page, pavement.x, pavement.y);
        if (!curb || !await isGround(page, curb.x, curb.y)) throw new Error('候车落点被遮挡');
        await page.touchscreen.tap(curb.x, curb.y);
        await expect.poll(async () => (await playerWorld(page)).y, { timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) }).toBeGreaterThanOrEqual(MAGIC.waitY - 18);
      }
      return;
    }
    const before = await playerWorld(page);
    const dx = MAGIC.stopX - before.x;
    const dy = MAGIC.waitY - before.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 60) break;
    trace.push(`(${before.x.toFixed(0)},${before.y.toFixed(0)})`);
    await panForRoom(page, box, { x: dx / dist, y: dy / dist });
    let tapped = false;
    outer: for (const reach of TAP_REACH) {
      for (const angle of TAP_ANGLES) {
        const a = Math.atan2(dy, dx) + (angle * Math.PI) / 180;
        const r = Math.min(dist, reach);
        const s = await worldToScreen(page, before.x + Math.cos(a) * r, before.y + Math.sin(a) * r);
        // 这个方向上那么远的点出了舞台就换近一点的；不把它硬拉回舞台边（拉回来的点就不是「朝站牌走」了）
        if (!s || !insideStage(box, s) || !(await isGround(page, s.x, s.y))) continue;
        await page.mouse.click(s.x, s.y);
        await walkSettled(page, before);
        trace.push(`${reach}/${angle}`);
        tapped = true;
        break outer;
      }
    }
    if (!tapped) {
      trace.push('no-ground');
      await waitAnimationFrames(page, 6, 400);
    }
  }
  throw new Error(`走不到魔法街站牌（主角位置和每一步的落点）：${trace.join(' ')}`);
}
