/**
 * 52 号 §6 / T08–T12 美容院三岗位 × 三难度（共 9 类工单）真实端到端业务闭环验收（iPad 1180×820）。
 *
 * 覆盖 3×3 = 9 类完整工单闭环（入职 → 服务端发单 → 顾客跨图入店 → 听语音需求 → 选服务 → 按序执行 →
 * 核对 → 收银找零 → 工资结算 → 租约释放），并验证：
 * - L1/L2/L3 难度契约（L1 双语<=3项 / L2 英文+按需中文 / L3 先听后分级提示 + 发型师 L3 展示全部 39 款发型）；
 * - 真实音频播放计划（Listen 重听写入非空 [data-last-clip] 且含本次语音片段）；
 * - 中途刷新恢复（L2/L3 多步未结单）；
 * - 操作取消后可重新继续（关闭选卡弹窗重开、走去收银台半途点空地取消后仍可重新结账）；
 * - 错误步骤拒绝、提前结账拦截（Please finish the service first.）、错误找零不发薪并支持重挑；
 * - 重复结算 409 拒绝且不发双薪；顾客所付服务费绝不进入员工钱包，工资严格落在 6–8 / 12–15 / 18–22 区间；
 * - 造型/美妆完工后离开去小镇（#/town），实名顾客的新外观 override 跨场景持久可见；
 * - 取消工单与结算终态刷新均不复活，且工位与 NPC 租约即时释放。
 *
 * 69 号存档规则：不再用整档 GET/PUT 复制角色或直写 mastery 等级；同一角色从 L1 起步，
 * L2/L3 由角色在美容院真实完成「独立、零提示、限时内」工单（服务端内核核验步骤后由场景上报
 * recordDifficulty，服务端自适应规则连续 5 次达标晋级）升到 english_listen 对应等级，
 * 再重新载入投影接取对应难度的正式验收工单。练习单不领薪，记录落库后经安娜菜单正常取消并释放租约。
 */
import type { Page } from '@playwright/test';
import { beautySalaryForTask, type BeautyRoleId } from '../../../../shared/actor/appearance';
import { postBeautyCommandAsPage, trackLiveWriterSessions } from './salonCommands';
import { salaryRangeForLevel } from '../../../src/core/education/difficulty';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import {
  closeAllDialogs,
  createCharacter,
  currentCharacterId,
  dismissGuide,
  expect,
  gotoScene,
  lastClipAfter,
  openApp,
  readEconomy,
  readSave,
  reloadAndContinue,
  tapWhenClear,
  test,
  until,
  type SaveSnapshot,
  waitCloudSaved,
  waitForSceneCameraSettled,
} from '../helpers';

const SALON_SCENE = '[data-beauty-salon-scene="true"]';
const SALON_WORLD = '.beauty-world';
const statusSlot = (page: Page) => page.locator('[data-scene-status-slot="true"]');
const beautyCustomer = (page: Page) => page.locator('[data-beauty-customer]');
const beautyMenu = (page: Page) => page.locator('[data-object-menu="true"]');

const BEAUTY_NEIGHBORS: Readonly<Record<string, readonly string[]>> = {
  reception: ['wash', 'color', 'makeup'],
  wash: ['reception', 'style', 'color', 'makeup'],
  style: ['wash', 'checkout', 'makeup', 'waiting_exit'],
  checkout: ['style', 'makeup', 'waiting_exit'],
  color: ['reception', 'wash', 'makeup'],
  makeup: ['wash', 'style', 'color', 'waiting_exit'],
  waiting_exit: ['style', 'checkout', 'makeup'],
};

function dist(from: string, goal: string): number {
  if (from === goal) return 0;
  const q: Array<[string, number]> = [[from, 0]];
  const seen = new Set([from]);
  while (q.length > 0) {
    const [cur, d] = q.shift()!;
    for (const next of BEAUTY_NEIGHBORS[cur] ?? []) {
      if (next === goal) return d + 1;
      if (!seen.has(next)) {
        seen.add(next);
        q.push([next, d + 1]);
      }
    }
  }
  return Number.POSITIVE_INFINITY;
}

async function goBeautyZone(page: Page, target: string): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    const targets = await page
      .locator('[data-zone-nav-target]')
      .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-zone-nav-target') ?? ''));
    if (targets.includes(target)) {
      await page.locator(`[data-zone-nav-target="${target}"]`).tap();
      await waitForSceneCameraSettled(page, SALON_WORLD, 'transform');
      return;
    }
    const next = targets.filter(Boolean).sort((a, b) => dist(a, target) - dist(b, target))[0];
    if (!next) break;
    await page.locator(`[data-zone-nav-target="${next}"]`).tap();
    await waitForSceneCameraSettled(page, SALON_WORLD, 'transform');
  }
  throw new Error(`美容院分区导航未能到达 ${target}`);
}

/** 69 号正式建角与进店流程：UI 创建向导（内部走 POST /api/v1/characters + open）→ 真实门户进入美容院。 */
async function prepareSalonCharacter(page: Page, nickname: string): Promise<{ id: string; nickname: string }> {
  await openApp(page);
  await createCharacter(page, { nickname });
  await dismissGuide(page);
  const id = (await currentCharacterId(page))!;
  expect(id).toBeTruthy();
  await waitCloudSaved(page, 1, { message: '初始化美容院员工角色没有同步到服务端' });
  await gotoScene(page, 'hair_salon');
  await expect(page.locator(SALON_SCENE)).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });
  return { id, nickname };
}

interface ListenMastery {
  readonly level: number;
  readonly streak: number;
  readonly clears: number;
}

function englishMasteryOf(save: SaveSnapshot | null): ListenMastery {
  const mastery = (save?.progress?.mastery ?? {}) as Record<string, Partial<ListenMastery> | undefined>;
  const entry = mastery.english_listen ?? {};
  return {
    level: Number(entry.level ?? 1),
    streak: Number(entry.streak ?? 0),
    clears: Number(entry.clears ?? 0),
  };
}

async function openAnnaMenu(page: Page): Promise<void> {
  await goBeautyZone(page, 'reception');
  await page.locator('[data-beauty-prop="reception_desk"]').click();
  await expect(beautyMenu(page)).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
}

/** 确保没有遗留活动工单且上一位顾客已释放离场（练习轮之间保持干净不变量）。 */
async function ensureNoActivePracticeOrder(page: Page): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    const active = (await readEconomy(page)).serviceWork ?? null;
    const customerCount = await beautyCustomer(page).count();
    if (!active && customerCount === 0) return;
    await openAnnaMenu(page);
    const cancelBtn = beautyMenu(page).locator('[data-oam-action="cancel_order"]');
    if ((await cancelBtn.count()) > 0 && (await cancelBtn.isVisible().catch(() => false))) {
      await cancelBtn.click();
    } else {
      await closeAllDialogs(page);
    }
    await expect.poll(async () => (await readEconomy(page)).serviceWork ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) }).toBeNull();
    await expect(beautyCustomer(page)).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  }
}

/**
 * 真实完成一张美容院服务练习单的全部服务步骤（零提示、零错选，保证 english_listen 独立成绩）：
 * - 全程只点真实菜单、真实顾客与真实服务卡，不直接提交 recordDifficulty；
 * - 顾客步行去工位期间用空地板点击让玩家同向走位（真实玩家行为），缩短服务端核验步骤间的可见耗时。
 */
async function runCleanPracticeServiceSteps(page: Page, opts: { readonly role: BeautyRoleId; readonly roleLabelRe: RegExp }): Promise<void> {
  let taskId: string | null = null;
  for (let attempt = 0; attempt < 6 && !taskId; attempt += 1) {
    await openAnnaMenu(page);
    const menu = beautyMenu(page);
    const cancelBtn = menu.locator('[data-oam-action="cancel_order"]');
    if ((await cancelBtn.count()) > 0 && (await cancelBtn.isVisible().catch(() => false))) {
      await cancelBtn.click();
      await expect.poll(async () => (await readEconomy(page)).serviceWork ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) }).toBeNull();
      await expect(beautyCustomer(page)).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
      continue;
    }
    const nextBtn = menu.locator('[data-oam-action="next_customer"]');
    if ((await nextBtn.count()) > 0 && (await nextBtn.isVisible().catch(() => false))) {
      await nextBtn.click();
    } else {
      await menu.locator('[data-oam-action="apply_work"]').click();
      const roleBtn = page.locator(`[data-beauty-role="${opts.role}"]`);
      await expect(roleBtn).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
      await roleBtn.click();
    }
    // 邻居日程忙碌或租约瞬时被占用时工单不会签发（场景提示稍后再点），照玩家重试点单
    taskId = await until(
      async () => (await readEconomy(page)).serviceWork?.taskId ?? null,
      '练习工单暂未签发成功',
      scaledTimeout('ACTION', 6_000),
    ).then((id) => id, () => null);
    if (!taskId) await closeAllDialogs(page);
  }
  expect(taskId, `美容院(${opts.role})练习工单未能通过安娜菜单正常签发`).toBeTruthy();
  await expect(statusSlot(page)).toContainText(opts.roleLabelRe, { timeout: scaledTimeout('UI_READY', 15_000) });

  const customer = beautyCustomer(page);
  await expect(customer).toHaveCount(1, { timeout: scaledTimeout('ACTOR_ARRIVED', 90_000) });
  await expect(customer).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 60_000) });
  await expect(customer).toHaveAttribute('data-activity', 'queue', { timeout: scaledTimeout('ACTOR_ARRIVED', 90_000) });
  await tapWhenClear(page, customer, { message: `美容院(${opts.role})练习单：点接待区顾客打招呼` });
  // 顾客目的地从 queue 变为服务椅 sit 即说明打招呼 perform 已执行（学习尝试计时从这一刻开始）
  await expect(customer).toHaveAttribute('data-activity', 'sit', { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });

  const plannedSteps = (await readEconomy(page)).serviceWork!.steps;
  const totalSteps = plannedSteps.length;
  expect(totalSteps).toBeGreaterThanOrEqual(1);
  for (let idx = 0; idx < totalSteps; idx += 1) {
    const dtoNow = (await readEconomy(page)).serviceWork!;
    expect(dtoNow.taskId).toBe(taskId);
    const step = dtoNow.steps[idx]!;
    expect(step.done).toBe(false);
    await goBeautyZone(page, step.zone);
    if (idx === 0) await tapSalonFloor(page).catch(() => undefined);
    await expect(customer).toHaveClass(/is-seated/, { timeout: scaledTimeout('ACTOR_ARRIVED', 45_000) });

    let pickerOpen = false;
    for (let attempt = 0; attempt < 5 && !pickerOpen; attempt += 1) {
      await tapWhenClear(page, customer, { message: `美容院(${opts.role})练习单：没打开第 ${idx + 1} 步弹窗` });
      pickerOpen = await page
        .locator(`[data-work-option="${step.serviceId}"]`)
        .waitFor({ state: 'visible', timeout: scaledTimeout('UI_READY', 8_000) })
        .then(() => true)
        .catch(() => false);
    }
    expect(pickerOpen).toBe(true);
    await page.locator(`[data-work-option="${step.serviceId}"]`).click();
    await expect(statusSlot(page).locator('[data-status-progress]')).toHaveText(`${idx + 1}/${totalSteps}`, { timeout: scaledTimeout('ACTION', 25_000) });

    if (idx + 1 < totalSteps) {
      await goBeautyZone(page, plannedSteps[idx + 1]!.zone);
      await tapSalonFloor(page).catch(() => undefined);
    }
  }

  await expect
    .poll(async () => (await readEconomy(page)).serviceWork?.status ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) })
    .toBe('ready_checkout');
}

/**
 * 通过真实工单把 english_listen 升到目标等级（升级只在服务端执行）：
 * 服务端规则要求 L1→L2 连续 5 次独立、零提示、≤25 秒；L2→L3 连续 5 次独立、零提示、≤35 秒。
 * 每张练习单由场景在学习编排核验后自动上报 recordDifficulty；等服务端 mastery.clears 递增确认落库后，
 * 再走安娜菜单取消未结练习单（不领工资、不重复计分），进入下一轮。
 */
async function trainEnglishListenToLevel(
  page: Page,
  opts: { readonly characterId: string; readonly role: BeautyRoleId; readonly roleLabelRe: RegExp; readonly targetLevel: 2 | 3 },
): Promise<void> {
  const maxRounds = opts.targetLevel === 2 ? 25 : 30;
  for (let round = 0; round < maxRounds; round += 1) {
    await ensureNoActivePracticeOrder(page);
    const before = englishMasteryOf(await readSave(page, opts.characterId));
    if (before.level >= opts.targetLevel) {
      expect(before.level).toBe(opts.targetLevel);
      return;
    }
    expect(before.level, `练习前 english_listen 等级应为目标的前一级（第 ${round + 1} 轮）`).toBe(opts.targetLevel - 1);

    await runCleanPracticeServiceSteps(page, opts);
    await expect
      .poll(async () => englishMasteryOf(await readSave(page, opts.characterId)).clears, {
        timeout: scaledTimeout('SAVE_CLOUD', 30_000),
        message: `美容院(${opts.role})第 ${round + 1} 轮练习完成后服务端 english_listen.clears 未递增`,
      })
      .toBeGreaterThan(before.clears);

    await ensureNoActivePracticeOrder(page);
  }
  throw new Error(`美容院(${opts.role})经真实工单练习未能在 ${maxRounds} 轮内升到 english_listen L${opts.targetLevel}`);
}

async function tapSalonFloor(page: Page): Promise<void> {
  const stage = await page.locator(SALON_SCENE).boundingBox();
  if (!stage) throw new Error('美容院场景不可见');
  for (const [fx, fy] of [[0.3, 0.8], [0.35, 0.7], [0.55, 0.65], [0.2, 0.85], [0.45, 0.75]] as const) {
    const x = stage.x + stage.width * fx;
    const y = stage.y + stage.height * fy;
    const free = await page.evaluate(([px, py]) => {
      const el = document.elementFromPoint(px, py);
      if (!el) return false;
      if (el.closest('[data-beauty-prop], [data-npc], [data-beauty-customer], [data-beauty-anna], [data-entity], [data-beauty-pet], .object-action-menu, .scene-zone-nav, .modal-backdrop, .world-bubble, .top-hud')) return false;
      return Boolean(el.closest('svg'));
    }, [x, y]);
    if (!free) continue;
    await page.mouse.click(x, y);
    return;
  }
  throw new Error('找不到空地板取消步行');
}

interface OrderRunOpts {
  readonly characterId: string;
  readonly role: BeautyRoleId;
  readonly roleLabelRe: RegExp;
  readonly expectedLevel: 1 | 2 | 3;
  readonly checkEarlyCheckoutBlock?: boolean;
  readonly checkWrongOption?: boolean;
  readonly checkModalCancelAndContinue?: boolean;
  readonly checkMidStepReload?: boolean;
  readonly checkWalkCancelRecovery?: boolean;
  readonly checkWrongChange?: boolean;
  readonly checkDuplicateSettle?: boolean;
  readonly checkCrossSceneNpcLook?: boolean;
}

async function runCompleteSalonWorkOrder(page: Page, opts: OrderRunOpts): Promise<void> {
  const coinsBefore = (await readEconomy(page)).coins;

  // 1. 应聘指定岗位，服务端签发指定难度工单
  await goBeautyZone(page, 'reception');
  await page.locator('[data-beauty-prop="reception_desk"]').click();
  await expect(beautyMenu(page)).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
  await beautyMenu(page).locator('[data-oam-action="apply_work"]').click();
  await page.locator(`[data-beauty-role="${opts.role}"]`).click();
  await expect(statusSlot(page)).toContainText(opts.roleLabelRe, { timeout: scaledTimeout('UI_READY', 15_000) });

  await expect
    .poll(async () => (await readEconomy(page)).serviceWork?.taskId ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) })
    .not.toBeNull();
  const issuedDto = (await readEconomy(page)).serviceWork!;
  expect(issuedDto.level).toBe(opts.expectedLevel);
  const [minSal, maxSal] = salaryRangeForLevel(opts.expectedLevel);
  expect(issuedDto.salary).toBe(beautySalaryForTask(opts.expectedLevel, issuedDto.taskId));
  expect(issuedDto.salary).toBeGreaterThanOrEqual(minSal);
  expect(issuedDto.salary).toBeLessThanOrEqual(maxSal);
  expect(issuedDto.expectedChange).toBe(issuedDto.customerPaidTotal - issuedDto.total);

  // 2. 等待实名顾客跨门户走到接待区
  const customer = beautyCustomer(page);
  await expect(customer).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 120_000) });
  await expect(customer).toHaveAttribute('data-activity', 'queue', { timeout: scaledTimeout('ACTOR_ARRIVED', 90_000) });

  // 提前点收银台拦截验证（不可跳过服务领薪）
  if (opts.checkEarlyCheckoutBlock) {
    await goBeautyZone(page, 'checkout');
    await page.locator('[data-beauty-prop="checkout_counter"]').click({ force: true });
    await expect(page.getByText(/请先完成顾客的全部服务|Please finish the service first/)).toBeVisible({ timeout: scaledTimeout('ACTION', 15_000) });
    await expect(page.locator('.checkout-counter')).toHaveCount(0);
    await closeAllDialogs(page);
    await goBeautyZone(page, 'reception');
  }

  // 3. 点接待区顾客打招呼 → 顾客入座第一张服务椅
  await tapWhenClear(page, customer, { message: `美容院(${opts.role}/L${opts.expectedLevel}): 点不到接待区顾客` });
  await expect(customer).toHaveClass(/is-seated/, { timeout: scaledTimeout('ACTOR_ARRIVED', 45_000) });

  // 4. 依次完成全部步骤（含难度提示核对、Listen 语音包播放、错项拦截、中途刷新或取消恢复）
  const totalSteps = issuedDto.steps.length;
  for (let idx = 0; idx < totalSteps; idx += 1) {
    if (opts.checkMidStepReload && idx === 1) {
      await reloadAndContinue(page, SALON_SCENE);
      await expect(statusSlot(page)).toContainText(opts.roleLabelRe, { timeout: scaledTimeout('UI_READY', 25_000) });
      await expect.poll(async () => (await readEconomy(page)).serviceWork?.taskId ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) }).toBe(issuedDto.taskId);
      await expect(customer).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 120_000) });
      await expect(customer).toHaveAttribute('data-activity', 'queue', { timeout: scaledTimeout('ACTOR_ARRIVED', 90_000) });
      await tapWhenClear(page, customer, { message: '刷新恢复后点不到顾客继续剩余步骤' });
      await expect(customer).toHaveClass(/is-seated/, { timeout: scaledTimeout('ACTOR_ARRIVED', 45_000) });
    }

    const dtoNow = (await readEconomy(page)).serviceWork!;
    const step = dtoNow.steps[idx]!;
    expect(step.done).toBe(false);
    await expect(customer).toHaveClass(/is-seated/, { timeout: scaledTimeout('ACTOR_ARRIVED', 35_000) });
    await goBeautyZone(page, step.zone);

    let pickerOpen = false;
    for (let attempt = 0; attempt < 5 && !pickerOpen; attempt += 1) {
      await tapWhenClear(page, customer, { message: `美容院(${opts.role}/L${opts.expectedLevel}): 没打开第 ${idx + 1} 步弹窗` });
      pickerOpen = await page
        .locator(`[data-work-option="${step.serviceId}"]`)
        .waitFor({ state: 'visible', timeout: scaledTimeout('UI_READY', 8_000) })
        .then(() => true)
        .catch(() => false);
    }
    expect(pickerOpen).toBe(true);

    const picker = page.locator('.beauty-work-picker');
    await expect(picker).toHaveAttribute('data-work-level', String(opts.expectedLevel));

    // 在首步验证难度提示显隐契约与真实语音播放（不再退回空片段）
    if (idx === 0) {
      if (opts.expectedLevel === 1) {
        await expect(picker.locator('[data-prompt-en]')).toHaveAttribute('data-prompt-en', 'visible');
        await expect(picker.locator('.beauty-work-zh')).toBeVisible();
        const optCount = await picker.locator('[data-work-option]').count();
        expect(optCount).toBeLessThanOrEqual(3);
      } else if (opts.expectedLevel === 2) {
        await expect(picker.locator('[data-prompt-en]')).toHaveAttribute('data-prompt-en', 'visible');
        await expect(picker.locator('.beauty-work-zh')).toHaveCount(0);
        await picker.getByRole('button', { name: /中文提示/ }).click();
        await expect(picker.locator('.beauty-work-zh')).toBeVisible();
      } else {
        await expect(picker.locator('[data-prompt-en]')).toHaveAttribute('data-prompt-en', 'hidden');
        await expect(picker.locator('.beauty-work-zh')).toHaveCount(0);
        if (opts.role === 'hair_stylist' && step.serviceId.startsWith('svc:hair_')) {
          expect(await picker.locator('[data-work-option]').count()).toBe(39);
        }
        await picker.getByRole('button', { name: /看英文/ }).click();
        await expect(picker.locator('[data-prompt-en]')).toHaveAttribute('data-prompt-en', 'visible');
        await picker.getByRole('button', { name: /看中文/ }).click();
        await expect(picker.locator('.beauty-work-zh')).toBeVisible();
      }
      const playedClip = await lastClipAfter(page, () => picker.getByRole('button', { name: /Listen 重听/ }).click());
      expect(playedClip, `${opts.role}/L${opts.expectedLevel} Listen 应播放真实语音包片段`).not.toBe('');
    }

    if (opts.checkWrongOption && idx === 0) {
      const wrong = picker.locator(`[data-work-option]:not([data-work-option="${step.serviceId}"])`).first();
      await wrong.click();
      await expect(page.getByText(/不是这项哦/)).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
      await page.getByRole('button', { name: /Got It|知道啦/ }).click();
      await expect(picker).toBeVisible();
      expect((await readEconomy(page)).serviceWork?.steps[idx]?.done).toBe(false);
    }

    if (opts.checkModalCancelAndContinue && idx === 0) {
      const closeBtn = page.locator('.beauty-work-modal').getByRole('button', { name: /Close|关闭/ }).first();
      if ((await closeBtn.count()) > 0 && (await closeBtn.isVisible())) {
        await closeBtn.click();
      } else {
        await closeAllDialogs(page);
      }
      await expect(picker).toBeHidden({ timeout: scaledTimeout('UI_READY', 6_000) });
      await tapWhenClear(page, customer, { message: '取消选卡弹窗后点顾客应能重新打开继续' });
      await expect(page.locator(`[data-work-option="${step.serviceId}"]`)).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
    }

    await page.locator(`[data-work-option="${step.serviceId}"]`).click();
    await expect(statusSlot(page).locator('[data-status-progress]')).toHaveText(`${idx + 1}/${totalSteps}`, { timeout: scaledTimeout('ACTION', 25_000) });
  }

  // 所有步骤完成后等待服务端推进到 ready_checkout
  await expect
    .poll(async () => (await readEconomy(page)).serviceWork?.status ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) })
    .toBe('ready_checkout');

  // 如果需要验证走到收银台半途中止并重开
  if (opts.checkWalkCancelRecovery) {
    await goBeautyZone(page, 'checkout');
    await page.locator('[data-beauty-prop="checkout_counter"]').click({ force: true });
    await tapSalonFloor(page);
    await expect(page.locator('.checkout-counter')).toHaveCount(0);
  }

  // 5. 到收银台输入总价 + 找零结算
  await goBeautyZone(page, 'checkout');
  await page.locator('[data-beauty-prop="checkout_counter"]').click({ force: true });
  const checkout = page.locator('.checkout-counter');
  await expect(checkout).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 35_000) });

  for (const ch of String(issuedDto.total)) {
    await checkout.locator('.checkout-key', { hasText: new RegExp(`^${ch}$`) }).tap();
  }
  await expect(checkout.locator('[data-checkout-input]')).toHaveText(String(issuedDto.total));
  await checkout.locator('.checkout-confirm-btn').tap();

  if (issuedDto.expectedChange > 0) {
    await expect(checkout.locator('[data-drawer-denom]').first()).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
    if (opts.checkWrongChange) {
      const wrongDenom = issuedDto.expectedChange === 1 ? 2 : 1;
      await checkout.locator(`[data-drawer-denom="${wrongDenom}"]`).tap();
      await checkout.locator('.checkout-pay-btn').tap();
      await expect(checkout.locator('.checkout-done-box')).toHaveCount(0);
      expect((await readEconomy(page)).coins).toBe(coinsBefore);
      await checkout.getByRole('button', { name: /Clear|重挑/ }).click();
    }
    let rem = issuedDto.expectedChange;
    for (const denom of [50, 20, 10, 5, 2, 1]) {
      const count = Math.floor(rem / denom);
      rem -= count * denom;
      for (let i = 0; i < count; i += 1) await checkout.locator(`[data-drawer-denom="${denom}"]`).tap();
    }
    expect(rem).toBe(0);
    await checkout.locator('.checkout-pay-btn').tap();
  }

  await expect(checkout.locator('.checkout-done-box')).toBeVisible({ timeout: scaledTimeout('SAVE_CLOUD', 25_000) });

  // 6. 工资只认服务端：员工钱包仅增加冻结工资，顾客服务费绝不入员工钱包
  const expectedAfter = coinsBefore + issuedDto.salary;
  await expect.poll(async () => (await readEconomy(page)).coins, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) }).toBe(expectedAfter);
  await expect.poll(async () => (await readEconomy(page)).serviceWork ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) }).toBeNull();

  // 7. 租约释放：顾客真实走出大门离开场景
  await expect(customer).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED', 45_000) });

  // 8. 重复结算同一 taskId 被 409 COMMAND_REJECTED 拒绝且不双发（带齐 69 写入资格三头与时钟观察，避免误中 CLOCK_CHANGED/VALIDATION）
  if (opts.checkDuplicateSettle) {
    const dupRes = await postBeautyCommandAsPage(page, opts.characterId, `t13_dupsettle_${Date.now()}`, {
      kind: 'complete_service_work',
      taskId: issuedDto.taskId,
      changeGiven: issuedDto.expectedChange,
    });
    expect(dupRes.status()).toBe(409);
    expect(((await dupRes.json()) as { error?: { code?: string } }).error?.code).toBe('COMMAND_REJECTED');
    expect((await readEconomy(page)).coins).toBe(expectedAfter);
  }

  // 9. 跨场景检验顾客新外观持久化（#/town 读取 npcBeautyOverrides 与实名 NPC）
  if (opts.checkCrossSceneNpcLook) {
    await closeAllDialogs(page);
    await gotoScene(page, 'town');
    await expect(page.locator('[data-town-2d="true"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 30_000) });
    const townEcon = await readEconomy(page);
    expect(townEcon.npcBeautyOverrides?.[issuedDto.npcId]).toBeTruthy();
    const npcOnMap = page.locator(`[data-npc-id="${issuedDto.npcId}"]`).first();
    await page.locator('[data-open-phone="true"]').tap();
    await page.locator('[data-sp-app="contacts"]').tap();
    await page.locator(`[data-sp-contact="${issuedDto.npcId}"]`).tap();
    await page.locator(`[data-sp-locate="${issuedDto.npcId}"]`).tap();
    await expect(npcOnMap).toBeInViewport();
  }
}

test.describe('52 号三岗位 × 三难度（9 类工单）全链路端到端验收（1180×820）', () => {
  test('洗护助理 L1/L2/L3：全链路结算、提前结账拦截、错项与错找零拒绝、防重领薪及取消不复活 @hair_salon', async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 1_200_000));
    trackLiveWriterSessions(page);
    const ch = await prepareSalonCharacter(page, '洗护小星');

    // L1（并校验提前结账拦截、错项拒绝、取消弹窗重开、重复结算 409）
    await runCompleteSalonWorkOrder(page, {
      characterId: ch.id,
      role: 'wash_assistant',
      roleLabelRe: /Wash Assistant|洗护助理/,
      expectedLevel: 1,
      checkEarlyCheckoutBlock: true,
      checkWrongOption: true,
      checkModalCancelAndContinue: true,
      checkDuplicateSettle: true,
    });

    // 再开一单后取消 → 刷新不可复活，租约释放
    await goBeautyZone(page, 'reception');
    await page.locator('[data-beauty-prop="reception_desk"]').click();
    await beautyMenu(page).locator('[data-oam-action="next_customer"]').click();
    await expect.poll(async () => (await readEconomy(page)).serviceWork?.taskId ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) }).not.toBeNull();
    await expect(beautyCustomer(page)).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 120_000) });
    await page.locator('[data-beauty-prop="reception_desk"]').click();
    await beautyMenu(page).locator('[data-oam-action="cancel_order"]').click();
    await expect.poll(async () => (await readEconomy(page)).serviceWork ?? null, { timeout: scaledTimeout('SAVE_CLOUD') }).toBeNull();
    await expect(beautyCustomer(page)).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
    await reloadAndContinue(page, SALON_SCENE);
    expect((await readEconomy(page)).serviceWork ?? null).toBeNull();
    await expect(beautyCustomer(page)).toHaveCount(0);

    // 真实工单把 english_listen 从 L1 升到 L2（服务端连续 5 次独立限时晋级），重开投影同步后接 L2 验收单
    await trainEnglishListenToLevel(page, {
      characterId: ch.id,
      role: 'wash_assistant',
      roleLabelRe: /Wash Assistant|洗护助理/,
      targetLevel: 2,
    });
    await reloadAndContinue(page, SALON_SCENE);
    await runCompleteSalonWorkOrder(page, {
      characterId: ch.id,
      role: 'wash_assistant',
      roleLabelRe: /Wash Assistant|洗护助理/,
      expectedLevel: 2,
      checkWalkCancelRecovery: true,
      checkWrongChange: true,
    });

    // 真实工单把 english_listen 从 L2 升到 L3，重开投影后接 L3（纯听力先隐藏原文 + 逐级提示 + 三步有序）
    await trainEnglishListenToLevel(page, {
      characterId: ch.id,
      role: 'wash_assistant',
      roleLabelRe: /Wash Assistant|洗护助理/,
      targetLevel: 3,
    });
    await reloadAndContinue(page, SALON_SCENE);
    await runCompleteSalonWorkOrder(page, {
      characterId: ch.id,
      role: 'wash_assistant',
      roleLabelRe: /Wash Assistant|洗护助理/,
      expectedLevel: 3,
    });
  });

  test('发型师 L1/L2/L3：L2中途刷新恢复、L3 全部39款发型站池与纯听提示、结算后顾客外观跨图可见 @hair_salon', async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 1_200_000));
    trackLiveWriterSessions(page);
    const ch = await prepareSalonCharacter(page, '发型小星');

    await runCompleteSalonWorkOrder(page, {
      characterId: ch.id,
      role: 'hair_stylist',
      roleLabelRe: /Hair Stylist|发型师/,
      expectedLevel: 1,
    });

    await trainEnglishListenToLevel(page, {
      characterId: ch.id,
      role: 'hair_stylist',
      roleLabelRe: /Hair Stylist|发型师/,
      targetLevel: 2,
    });
    await reloadAndContinue(page, SALON_SCENE);
    await runCompleteSalonWorkOrder(page, {
      characterId: ch.id,
      role: 'hair_stylist',
      roleLabelRe: /Hair Stylist|发型师/,
      expectedLevel: 2,
      checkMidStepReload: true,
    });

    await trainEnglishListenToLevel(page, {
      characterId: ch.id,
      role: 'hair_stylist',
      roleLabelRe: /Hair Stylist|发型师/,
      targetLevel: 3,
    });
    await reloadAndContinue(page, SALON_SCENE);
    await runCompleteSalonWorkOrder(page, {
      characterId: ch.id,
      role: 'hair_stylist',
      roleLabelRe: /Hair Stylist|发型师/,
      expectedLevel: 3,
      checkCrossSceneNpcLook: true,
    });
  });

  test('美容师 L1/L2/L3：全难度妆容/瞳色有序服务、L3分步解锁与跨场景 NPC 妆容投影 @hair_salon', async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 1_200_000));
    trackLiveWriterSessions(page);
    const ch = await prepareSalonCharacter(page, '美妆小星');

    await runCompleteSalonWorkOrder(page, {
      characterId: ch.id,
      role: 'makeup_artist',
      roleLabelRe: /Makeup Artist|美容师/,
      expectedLevel: 1,
      checkWrongChange: true,
    });

    await trainEnglishListenToLevel(page, {
      characterId: ch.id,
      role: 'makeup_artist',
      roleLabelRe: /Makeup Artist|美容师/,
      targetLevel: 2,
    });
    await reloadAndContinue(page, SALON_SCENE);
    await runCompleteSalonWorkOrder(page, {
      characterId: ch.id,
      role: 'makeup_artist',
      roleLabelRe: /Makeup Artist|美容师/,
      expectedLevel: 2,
      checkModalCancelAndContinue: true,
    });

    await trainEnglishListenToLevel(page, {
      characterId: ch.id,
      role: 'makeup_artist',
      roleLabelRe: /Makeup Artist|美容师/,
      targetLevel: 3,
    });
    await reloadAndContinue(page, SALON_SCENE);
    await runCompleteSalonWorkOrder(page, {
      characterId: ch.id,
      role: 'makeup_artist',
      roleLabelRe: /Makeup Artist|美容师/,
      expectedLevel: 3,
      checkCrossSceneNpcLook: true,
    });
  });
});
