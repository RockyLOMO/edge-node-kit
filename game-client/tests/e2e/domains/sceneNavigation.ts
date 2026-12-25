/**
 * gotoScene 的合法 UI 跨图实现：只用孩子真实会点的公共入口（门户正门、出口门、分区镜头按钮、长按家长齿轮），
 * 不改地址栏、不传送、不强制解锁、不改角色或存档，跨图保留当前账号与角色。
 *
 * 模块边界：
 * - helpers.gotoScene 动态加载本模块，静态依赖方向仍是 portals / shopping → helpers，不构成静态循环；
 * - 本模块绝不调用 gotoScene 或 fixture.openScene（openScene 会新建角色且回调 gotoScene），避免递归与换角色；
 * - 技术等待统一用 helpers 的分类等待 / scaledTimeout，不另写固定 sleep 掩盖缺陷（长按齿轮 3 秒除外，那是产品真实时间语义）。
 */
import type { Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { formatMinuteOfDay, isShopId, SHOP_HOURS } from '../../../../shared/clock/worldSchedule';
import { townBuildingById } from '../../../src/core/scene/town/townLayout';
import {
  closeAllDialogs,
  closeCelebrations,
  dismissGuide,
  expect,
  goHomeZone,
  swipeTouch,
  until,
  waitForSceneCameraSettled,
} from '../helpers';
import { leaveBank, leaveHome, visitFromTown, type TownBuildingId } from './portals';
import { dismissRouteSticker, leaveSupermarket } from './shopping';

/** 与 src/main.ts 的 SCENES / LAZY_SCENES 对齐的可路由场景；原 salon 已退役，comingSoon 预告建筑没有室内路由。 */
const ROUTABLE_SCENES = new Set([
  'town', 'home', 'supermarket', 'bank', 'bus_company', 'hair_salon', 'boutique', 'bakery', 'shop', 'garden', 'english', 'parent',
]);

/** 小镇里可通过 visitFromTown 真实走近正门并进入的目标场景。 */
const TOWN_ENTERABLE_SET = new Set([
  'home', 'supermarket', 'bank', 'bus_company', 'hair_salon', 'boutique', 'bakery', 'shop', 'garden', 'english',
]);

/**
 * HUD「回到小镇地图」能合法回到小镇的场景：
 * - boutique / bus_company 注册了公共 registerHudExitInterceptor，会走真实门户回镇；
 * - bakery / shop / garden / english 是 plainMap，plainMapPortal 支持回 town；
 * - bank / hair_salon 没有该拦截也不是 plainMap，必须点室内出口门；home 走玄关出门；supermarket 走超市出口站。
 */
const HUD_TO_TOWN_SCENES = new Set(['boutique', 'bus_company', 'bakery', 'shop', 'garden', 'english']);

const MAX_HOPS = 8;

interface PageDiagnostics {
  scene: string | null;
  hash: string;
  hint: string | null;
  toast: string | null;
  modal: string | null;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function mountedScene(page: Page): Promise<string | null> {
  return page.evaluate(() => document.querySelector('#app')?.getAttribute('data-game-scene') ?? null);
}

/** 只读页面现场（单次 evaluate，不算无障碍树）：失败时报错能分清是锁定、打烊、弹窗拦截还是没走到。 */
function pageDiagnostics(page: Page): Promise<PageDiagnostics> {
  return page.evaluate(() => {
    const clean = (el: Element | null | undefined): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
    const hint = [...document.querySelectorAll<HTMLElement>('[data-entity-hint="true"]')]
      .find((el) => !el.hidden && el.classList.contains('is-open'));
    const toast = document.getElementById('toast');
    const modal = [...document.querySelectorAll<HTMLElement>('.modal-backdrop.open')].at(-1);
    const modalText = modal ? `${clean(modal.querySelector('.modal-title'))} ${clean(modal.querySelector('.modal-body'))}`.trim() : '';
    return {
      scene: document.querySelector('#app')?.getAttribute('data-game-scene') ?? null,
      hash: window.location.hash,
      hint: hint ? clean(hint) : null,
      toast: toast?.classList.contains('show') ? clean(toast) : null,
      modal: modalText ? modalText.slice(0, 240) : null,
    };
  });
}

function classifyBlock(diag: PageDiagnostics): string {
  const evidence = [diag.hint, diag.toast, diag.modal].filter(Boolean).join(' ');
  if (/Locked|未解锁|完成新手故事后开放|后开放/.test(evidence)) return '锁定/未解锁';
  if (/Closed|已打烊|未营业/.test(evidence)) return '未营业/已打烊';
  if (/建设中|Coming Soon/i.test(evidence)) return '建设中（comingSoon）';
  if (/请先走到相应的门口|Please go to the door/.test(evidence)) return '缺少成对门户（未走到对应门口）';
  if (/未付商品|未结账|结束打工|Put down the tray|门口.*结账|收银台结账/.test(evidence)) return '出口门禁拦截（未结账/打工中/手持托盘）';
  if (/这个入口已关闭|请更新游戏|暂时没有加载成功/.test(evidence)) return '路由拒绝或场景加载失败';
  if (diag.modal) return '被弹窗拦住';
  return '门户未完成或不可达';
}

/** 跳与跳之间清掉会挡住下一次点击的弹层/就近菜单；到达最终目标后绝不清，保留用例要检查的贴纸或弹窗。 */
async function clearOverlaysForHop(page: Page): Promise<void> {
  await dismissGuide(page);
  await closeCelebrations(page);
  await closeAllDialogs(page);
  const menu = page.locator('[data-object-menu="true"]').first();
  if (await menu.isVisible().catch(() => false)) {
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden({ timeout: scaledTimeout('UI_READY') }).catch(() => undefined);
  }
}

/**
 * 确认 #app[data-game-scene] 真正切到目标且地址栏 hash 也是目标（拒绝「地址被恢复」的提前返回）。
 * 用页内 DOM 属性轮询（until），避免 web-first 断言在挂载前反复重算全页无障碍树把主线程占满。
 * changeMap 预备超时但服务端已确认出门时会弹唯一的「Ready / 可以出发了 · 继续前往」，点它自己的继续按钮完成该次已确认门户。
 */
async function waitForMountedScene(page: Page, target: string, timeoutMs: number): Promise<void> {
  await until(
    async () => {
      const state = await page.evaluate(() => ({
        scene: document.querySelector('#app')?.getAttribute('data-game-scene') ?? null,
        hashPath: window.location.hash.split('?')[0],
      }));
      if (state.scene === target && state.hashPath === `#/${target}`) return true;
      const cont = page.getByRole('button', { name: /Continue \/ 继续前往/ });
      if (await cont.isVisible().catch(() => false)) {
        await cont.click({ timeout: scaledTimeout('UI_READY', 2_000) }).catch(() => undefined);
      }
      return undefined;
    },
    `gotoScene：未等到 #app[data-game-scene="${target}"] 且地址栏停在 #/${target}`,
    timeoutMs,
    () => pageDiagnostics(page),
  );
  await expect(page.locator('#app')).toBeVisible();
  await expect(page.locator('#app')).toHaveAttribute('data-game-scene', target);
  await expect(page).toHaveURL(new RegExp(`#/${escapeRegExp(target)}$`));
}

/**
 * 包一跳操作：抛错时若已经走到了这一步预期的落点则交给循环继续确认（不把已完成的切换判成失败），
 * 否则带上锁定/打烊/弹窗现场与原始错误明确抛出，绝不静默返回。
 */
async function runStep(
  page: Page,
  isArrived: () => Promise<boolean>,
  label: string,
  target: string,
  action: () => Promise<void>,
): Promise<void> {
  try {
    await action();
  } catch (cause) {
    if (await isArrived().catch(() => false)) return;
    const diag = await pageDiagnostics(page).catch(() => null);
    const reason = diag ? classifyBlock(diag) : '执行异常';
    const detail = diag ? `；现场状态：${JSON.stringify(diag)}` : '';
    throw new Error(`gotoScene → "${target}" 在步骤「${label}」失败（${reason}）${detail}；原始错误：${(cause as Error)?.message ?? String(cause)}`, { cause });
  }
}

async function tapHudBack(page: Page): Promise<void> {
  const back = page.getByRole('button', { name: '回到小镇地图', exact: true });
  await expect(back).toBeVisible({ timeout: scaledTimeout('UI_READY') });
  await back.tap();
}

async function holdParentGear(page: Page): Promise<void> {
  const gear = page.locator('[data-parent-gear="true"]');
  await expect(gear).toBeVisible({ timeout: scaledTimeout('UI_READY') });
  const box = (await gear.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  try {
    // 长按 3 秒是产品真实时间语义，不套机器倍率
    await page.waitForTimeout(3_100);
  } finally {
    await page.mouse.up();
  }
}

/** 美容院 HUD 回镇没有走成对门户（会被路由提示先走到门口），真实出口是 entry_door / exit_door 两个门热点（handlePropTap 直达）。 */
async function leaveHairSalonViaDoorAction(page: Page): Promise<void> {
  const door = page.locator('[data-beauty-prop="exit_door"]');
  await expect(door).toHaveCount(1);
  const stage = await page.locator('.beauty-viewport').boundingBox();
  if (!stage) throw new Error('读不到美容院可视区域 .beauty-viewport');
  const centre = { x: stage.x + stage.width / 2, y: stage.y + stage.height / 2 };
  // 与既有美容院出门用例（home.doc55-e09）同一手势：先把门滑到舞台中部净空区，镜头停稳再点
  for (let i = 0; i < 8; i++) {
    const rect = await door.boundingBox();
    if (!rect) throw new Error('找不到美容院出口门 [data-beauty-prop="exit_door"]');
    const dx = centre.x - (rect.x + rect.width / 2);
    const dy = centre.y - (rect.y + rect.height / 2);
    if (Math.abs(dx) <= stage.width * 0.25 && Math.abs(dy) <= stage.height * 0.2) break;
    const shiftX = Math.sign(dx) * Math.min(Math.abs(dx), stage.width * 0.55);
    const shiftY = Math.sign(dy) * Math.min(Math.abs(dy), stage.height * 0.45);
    await swipeTouch(page, { x: centre.x - shiftX / 2, y: centre.y - shiftY / 2 }, { x: centre.x + shiftX / 2, y: centre.y + shiftY / 2 });
    await waitForSceneCameraSettled(page, '.beauty-world', 'transform');
  }
  await expect(door).toBeInViewport({ ratio: 0.5 });
  await door.tap();
}

/** 进楼前预检小镇立面状态：锁定 / 建设中 / 打烊时立刻明确失败，不白跑长距离也不在 60 秒等待后才报。 */
async function assertTownBuildingEnterable(page: Page, building: string): Promise<void> {
  const node = page.locator(`[data-town-building="${building}"]`);
  await expect(node, `小镇地图上找不到建筑 ${building}`).toHaveCount(1);
  const state = await node.evaluate((el) => ({
    locked: el.classList.contains('is-locked'),
    soon: el.classList.contains('is-soon'),
    open: el.getAttribute('data-open'),
  }));
  const def = townBuildingById(building);
  if (state.soon || def?.comingSoon) {
    throw new Error(`建筑 ${building} 仍在建设中（comingSoon），没有可进入的室内`);
  }
  if (state.locked) {
    throw new Error(`建筑 ${building} 锁定/未解锁（小镇立面带 is-locked），合法 UI 入口当前不可用（不强制解锁）`);
  }
  if (state.open === 'false') {
    const hours = isShopId(building)
      ? `${formatMinuteOfDay(SHOP_HOURS[building].openMinute)}–${formatMinuteOfDay(SHOP_HOURS[building].closeMinute)}`
      : '未知';
    throw new Error(`建筑 ${building} 当前未营业/已打烊（营业时间 ${hours}，立面 data-open="false"），按规则打烊不接收新增入场`);
  }
}

export async function gotoSceneByUi(page: Page, scene: string): Promise<void> {
  const target = scene.trim().replace(/^#?\/?/, '').split('?')[0] || '';
  if (!ROUTABLE_SCENES.has(target)) {
    const why = target === 'salon'
      ? '原 salon 场景已退役，美容院现地图 ID 为 hair_salon（本助手不静默改投其它场景）。'
      : '它不在现行 SCENES / LAZY_SCENES 路由表里（含 comingSoon 预告建筑）。';
    throw new Error(`gotoScene 不支持目标 "${scene}"：${why}若用例要测非法/锁定地址跳转，请显式使用 setSceneHash。`);
  }

  // 同地图幂等：当前已挂载目标场景就直接返回，不重挂场景、不改地址栏、不动任何控件
  if ((await mountedScene(page)) === target) {
    await expect(page.locator('#app')).toHaveAttribute('data-game-scene', target);
    return;
  }

  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const cur = await mountedScene(page);
    if (cur === target) {
      await waitForMountedScene(page, target, scaledTimeout('NAVIGATION'));
      return;
    }
    if (cur === null) {
      await until(() => mountedScene(page), 'gotoScene：页面一直没有挂载任何游戏场景', scaledTimeout('NAVIGATION'), () => pageDiagnostics(page));
      continue;
    }

    // parent 是路由覆盖层（play.mapId 不变）：进家长中心用 HUD 长按齿轮；离开走它自己的 HUD 返回按钮
    if (target === 'parent') {
      await runStep(page, async () => (await mountedScene(page)) === 'parent', '长按顶部齿轮进入家长中心', target, async () => {
        await clearOverlaysForHop(page);
        await holdParentGear(page);
        await waitForMountedScene(page, 'parent', scaledTimeout('NAVIGATION'));
      });
      continue;
    }
    if (cur === 'parent') {
      await runStep(page, async () => {
        const now = await mountedScene(page);
        return now !== null && now !== 'parent';
      }, '从家长中心经 HUD 返回角色所在地图', target, async () => {
        await tapHudBack(page);
        await until(
          async () => {
            const now = await mountedScene(page);
            return now && now !== 'parent' ? now : undefined;
          },
          'gotoScene：从家长中心点「回到小镇地图」后场景未切回',
          scaledTimeout('NAVIGATION'),
          () => pageDiagnostics(page),
        );
      });
      continue;
    }

    if (cur === 'town') {
      if (!TOWN_ENTERABLE_SET.has(target)) {
        throw new Error(`gotoScene：小镇正门没有通往 "${target}" 的合法建筑入口（现场：${JSON.stringify(await pageDiagnostics(page))}）`);
      }
      await runStep(page, async () => (await mountedScene(page)) === target, `在小镇走近并进入 ${target}`, target, async () => {
        // 第一次走完生活路线进镇可能弹「获得新贴纸」盖住小镇，收掉后再预检与走进楼
        await dismissRouteSticker(page);
        await clearOverlaysForHop(page);
        await assertTownBuildingEnterable(page, target);
        await visitFromTown(page, target as TownBuildingId);
        await waitForMountedScene(page, target, scaledTimeout('NAVIGATION', 30_000));
      });
      continue;
    }

    // 其余室内 / plainMap 先经各自真实出口回小镇，下一轮再从 town 走正门去目标
    await runStep(page, async () => (await mountedScene(page)) === 'town', `从 ${cur} 经真实出口回小镇`, target, async () => {
      await clearOverlaysForHop(page);
      if (cur === 'home') {
        await goHomeZone(page, 'entryway');
        await leaveHome(page);
      } else if (cur === 'supermarket') {
        await leaveSupermarket(page);
      } else if (cur === 'bank') {
        await leaveBank(page);
      } else if (HUD_TO_TOWN_SCENES.has(cur)) {
        await tapHudBack(page);
      } else if (cur === 'hair_salon') {
        await leaveHairSalonViaDoorAction(page);
      } else {
        throw new Error(`当前场景 "${cur}" 未登记合法回镇出口`);
      }
      await waitForMountedScene(page, 'town', scaledTimeout('ACTOR_ARRIVED', 60_000));
    });
  }
  throw new Error(`gotoScene('${target}') 经过 ${MAX_HOPS} 跳仍未到达目标：${JSON.stringify(await pageDiagnostics(page))}`);
}
