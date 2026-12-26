import type { Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { expect, goHomeZone, swipeTouch, waitForSceneCameraSettled } from '../helpers';
import { TOWN_BUILDINGS, TOWN_ZONES, type TownBuildingDef } from '../../../src/core/scene/town/townLayout';
import { playerWorld, walkTownTo } from './townWalk';

/** 能这样走近的小镇建筑：TOWN_BUILDINGS 里有正门、点了能进去的 */
export type TownBuildingId = 'home' | 'supermarket' | 'bank' | 'bus_company' | 'hair_salon' | 'boutique' | import('../../../../shared/save/portals').PlainTownMapId;

const townBuilding = (building: TownBuildingId): TownBuildingDef => {
  const def = TOWN_BUILDINGS.find((b) => b.id === building);
  if (!def) throw new Error(`TOWN_BUILDINGS 里没有建筑 ${building}`);
  return def;
};

/** 建筑正门前的空路（世界坐标）：门口站位（doorY，离墙基 26）再往外 24 个单位，还在门前的人行道上 */
export function townDoorForecourt(building: TownBuildingId): { x: number; y: number } {
  const def = townBuilding(building);
  return { x: def.doorX, y: def.doorY + 24 };
}

/**
 * 分区只定位到街区中心。大型建筑可能占满整屏，找不到空地作为拖动起点。
 * 小镇允许从建筑上开始滑动镜头，真实触控把门前人行道带入视野后，走路仍只点空地。
 */
export async function frameForecourt(page: Page, target: { x: number; y: number }): Promise<void> {
  const stage = page.locator('.town-2d-svg');
  // 从当前可点的邻区选择能减少拖动次数的焦点，不能假定门一定在分区中心。
  const nav = page.locator('.scene-zone-nav [data-zone-nav-target]:not(.is-occluded):visible');
  const visited = new Set<string>();
  const view = () => stage.evaluate((svg: SVGSVGElement) => {
    const {x, y, width, height} = svg.viewBox.baseVal;
    return {x: x + width / 2, y: y + height / 2, width, height};
  });
  let current = await view();
  const distance = (point: {x: number; y: number}) =>
    Math.max(Math.abs(target.x - point.x) / current.width, Math.abs(target.y - point.y) / current.height);
  while (distance(current) > 1) {
    const visible = await nav.evaluateAll(buttons => buttons.map(el => el.getAttribute('data-zone-nav-target')));
    const next = TOWN_ZONES.filter(z => visible.includes(z.id) && !visited.has(z.id) && z.focusAnchor)
      .sort((a,b) => distance(a.focusAnchor!) - distance(b.focusAnchor!))[0];
    if (!next || distance(next.focusAnchor!) >= distance(current) - .5) break;
    visited.add(next.id);
    await page.locator('[data-zone-nav-target="' + next.id + '"]:not(.is-occluded)').tap();
    await waitForSceneCameraSettled(page, '.town-2d-svg', 'viewBox');
    current = await view();
  }
  const limit = Math.ceil(distance(current) / .4) + 4;
  for (let step = 0; step < limit; step++) {
    const swipe = await stage.evaluate((svg: SVGSVGElement, point) => {
      const matrix = svg.getScreenCTM();
      if (!matrix) throw new Error('小镇镜头没有可用的屏幕变换');
      const position = new DOMPoint(point.x, point.y).matrixTransform(matrix);
      const { left, top, width, height } = svg.getBoundingClientRect();
      const dx = left + width * .5 - position.x;
      const dy = top + height * .64 - position.y;
      if (Math.abs(dx) <= width * .17 && Math.abs(dy) <= height * .12) return null;
      const sx = Math.max(-width * .64, Math.min(width * .64, dx));
      const sy = Math.max(-height * .46, Math.min(height * .46, dy));
      const from = { x: left + width * .5 - sx / 2, y: top + height * .54 - sy / 2 };
      const hit = document.elementFromPoint(from.x, from.y);
      if (!hit || !svg.contains(hit)) throw new Error('小镇镜头滑动起点被界面挡住');
      return { from, to: { x: from.x + sx, y: from.y + sy } };
    }, target);
    if (!swipe) return;
    await swipeTouch(page, swipe.from, swipe.to);
    await waitForSceneCameraSettled(page, '.town-2d-svg', 'viewBox');
  }
  throw new Error(`未能将小镇门前 (${target.x}, ${target.y}) 滑到可交互区域`);
}

/**
 * 49 号 §3 + 57 号：在小镇里先让主角一路跑到建筑正门前的空路，之后 enterTownBuilding 单点建筑只要走完门口那几步。
 * 镜头一屏只有约 520×360 个世界单位：从镇子的另一头（公交公司门口 → 超市约 3800 个单位）单点建筑、按步行速度
 * 走过去要一分多钟，超过 enterTownBuilding 的等待。镜头先点按能缩短距离的邻区，
 * 剩下的距离再拖。主角已经在门口附近时不折腾。
 */
export async function sprintTownNearBuilding(page: Page, building: TownBuildingId): Promise<void> {
  const forecourt = townDoorForecourt(building);
  const me = await playerWorld(page);
  if (Math.hypot(forecourt.x - me.x, forecourt.y - me.y) <= 300) return;
  await frameForecourt(page, forecourt);
  await walkTownTo(page, forecourt, { arriveWithin: 120, sprint: true, settleMs: scaledTimeout('ACTOR_ARRIVED', 150_000) });
}

/** 已经走出建筑后，沿街前往另一个真实入口。 */
export async function visitFromTown(page: Page, building: TownBuildingId): Promise<void> {
  await expect(page.locator('.town-2d-svg')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 60_000) });
  await sprintTownNearBuilding(page, building);
  await enterTownBuilding(page, building);
}

export async function leaveHome(page: Page) {
  const door = page.getByRole('button', { name: 'Door 出门去小镇', exact: true });
  const inView = await door.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.right > 0 && rect.left < window.innerWidth && rect.bottom > 0 && rect.top < window.innerHeight;
  });
  if (!inView) await goHomeZone(page, 'entryway');
  await expect(door).toBeInViewport();
  await door.tap();
  await expect(page).toHaveURL(/#\/town$/, { timeout: scaledTimeout('NAVIGATION', 30_000) });
}

export async function viewTownBuilding(page: Page, building: TownBuildingId) {
  const target = page.locator(`[data-town-building="${building}"]`);
  await frameForecourt(page, townDoorForecourt(building));
  await expect(target).toBeInViewport();
  return target;
}

export async function enterTownBuilding(page: Page, building: TownBuildingId) {
  const target = await viewTownBuilding(page, building);
  await target.tap();
  // 47 号 §3.1：单一动作直接执行——不再弹出只有一项的菜单，点一次直接走到门口并进入
  await expect(page.locator('[data-object-menu="true"]')).toBeHidden();
  // 小镇两栋建筑之间要走真实的路（银行 → 小屋约 2400 世界单位）：机器忙、帧间隔顶到 dt 上限（100ms）时这段路要走 30 秒上下，
  // 30 秒的上限贴着实际耗时（2026-12-17 本机重跑 four-scenes-inventory 两次都差约 100 单位没走到）；留出两倍余量。
  // 比这还远的（例如从镇另一头来）先走 sprintTownNearBuilding，别指望这 60 秒
  await expect(page).toHaveURL(new RegExp(`#/${building}$`), { timeout: scaledTimeout('ACTOR_ARRIVED', 60_000) });
}

/**
 * 从银行任一镜头分区经真实出口门回小镇。`from` 保留用于兼容既有调用，镜头分区不再依赖调用方手填：
 * 线性分区只渲染当前区的左右邻区按钮（`.is-occluded` 只是 opacity:0 但不可点，须排除），
 * 沿右侧邻区（或直接指向 Exit 的按钮）走到 Exit 区后点出口门即可，从 entrance / ticket / counters 任意区出发都成立。
 */
export async function leaveBank(page: Page, _from: 'entrance' | 'ticket' = 'entrance'): Promise<void> {
  await expect(page.locator('[data-bank-stage="true"]')).toBeVisible({ timeout: scaledTimeout('UI_READY') });
  for (let step = 0; step < 8; step++) {
    const exitBtn = page.locator('.scene-zone-nav [data-zone-nav-target="exit"]:not(.is-occluded)');
    const rightBtn = page.locator('.scene-zone-nav [data-zone-nav-dir="right"]:not(.is-occluded)');
    const hasExit = (await exitBtn.count()) > 0;
    if (!hasExit && (await rightBtn.count()) === 0) break;
    await (hasExit ? exitBtn.first() : rightBtn.first()).tap();
    await waitForSceneCameraSettled(page, '[data-bank-stage] .bank-world', 'transform');
  }
  const exit = page.locator('[data-bank-hotspot="exit_door"]');
  await expect(exit).toBeInViewport();
  await exit.tap();
  // 47 号 §3.1：出口只有「走出星光银行」一个动作，点一次直接走过去离开
  await expect(page).toHaveURL(/#\/town$/, { timeout: scaledTimeout('NAVIGATION', 30_000) });
}
