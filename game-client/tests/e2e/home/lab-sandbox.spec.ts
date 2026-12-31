import type { Locator, Page, TestInfo } from '@playwright/test';
import { test, expect, SUB } from '../helpers';
import { openLab } from '../domains/dynamicVisual';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { ACTOR_JOG_SPEED } from '../../../src/core/scene/navigation/spatialAnchors';
import { HUMANOID_RADIUS } from '../../../src/core/scene/movement/actorFootprints';
import { DUCK_SWIM_PROFILE, PET_FAMILIES_V2_PROFILES, petGaitTuningOf } from '../../../src/core/scene/movement/petGaitFamilies';
import { LAB_GAIT_SCALE } from '../../../src/core/scene/movement/humanGait3d';
import { actorArtTransform, WORLD_HUMAN_FRAME } from '../../../src/core/scene/actor/indoorActorProfile';
import type { MotionLabSandboxHandle, SandboxOptions } from '../../../src/ui/scene/movement/motionLabSandbox';

test.use({ testAccount: false, fastVoicePack: false });

type LabWindow = typeof window & {
  motionLab: {
    sandbox: MotionLabSandboxHandle | null;
    telemetry(): { cadenceHz: number };
  };
  labBindings(): { frames: number; keydown: number; keyup: number };
};
type Target = SandboxOptions['control'];
type Point = { x: number; y: number };
const DEFAULT_RUN_X = 1.10;
const RUN_CADENCE = 192 / 46;

const control = (page: Page, name: keyof SandboxOptions) => page.locator('[data-sandbox-control="' + name + '"]');
const action = (page: Page, name: string) => page.locator('[data-sandbox-action="' + name + '"]');
const shot = (page: Page, info: TestInfo, name: string) => page.screenshot({ scale: 'css', path: info.outputPath(name + '.png') });

test('验收目录 · 人物与宠物预设、沙盒返回和旧采集直达 @motion-lab', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 120_000));
  const home = page.getByRole('heading', { name: '验收实验室' });
  const back = page.getByRole('link', { name: '返回目录' });
  await page.goto(SUB + 'lab/');
  await expect(home).toBeVisible();
  const links = page.locator('a[data-lab-link]');
  const ids = ['sandbox', 'motion', 'compare', 'pets', 'capture', 'outfits', 'faces', 'shoes', 'icons', 'seated'];
  expect(await links.evaluateAll(nodes => nodes.map(n => new URL((n as HTMLAnchorElement).href).searchParams.get('mode')))).toEqual(ids);
  await expect(links.last()).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => 'motionLab' in window)).toBe(false);
  for (const [mode, actor] of [['motion', 'boy'], ['pets', 'cat'], ['sandbox', '']] as const) {
    await page.locator(`[data-lab-link="${mode}"]`).tap();
    await expect(page.locator('html')).toHaveAttribute('data-lab', 'ready');
    if (actor) await expect(page.getByLabel('角色', { exact: true })).toHaveValue(actor);
    else await expect(page.locator('[data-sandbox-stage]')).toBeVisible();
    await back.tap();
    await expect(home).toBeVisible();
  }
  await page.goto(SUB + 'lab/?motionLab=1');
  await expect(page.locator('[data-sandbox-stage]')).toBeVisible();
  await openLab(page);
  await expect(page.locator('#app')).toHaveAttribute('data-lab-view', 'capture');
  await expect(back).toHaveCount(0);
});

test('验收目录 · 实看坐姿裤靴，切换男女动作并将预设带到采集 @motion-lab', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 120_000));
  await page.goto(SUB + 'lab/');
  await page.locator('[data-lab-link="seated"]').tap();
  const board = page.getByRole('group', { name: '椅坐裤靴' });
  await expect(board).toBeVisible();
  await expect(board.locator('svg.character-svg')).toHaveCount(18);
  await expect(board.locator('.is-seated-side [data-seated-pants] [data-part="sit"]').first()).toBeVisible();
  await expect(board.locator('.is-seated-side [data-shoe="shoes_ankle_boot"]').first()).toBeVisible();
  const lastCard = board.locator('[data-study-card]').last();
  const cardLabel = await lastCard.getAttribute('aria-label');
  const box = (await lastCard.boundingBox())!;
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toHaveAttribute('aria-label', cardLabel!);
  await dialog.getByRole('button', { name: '关闭' }).tap();
  await expect(dialog).toBeHidden();
  await page.getByRole('link', { name: /返回目录/ }).tap();
  await page.locator('[data-lab-link="compare"]').tap();
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await expect(page.locator('.cmp-board .dir-view')).toHaveCount(8);
  await page.getByLabel('搭配', { exact: true }).selectOption('rain');
  for (const label of ['走路', '跑步', '蹦跳']) {
    await button(label).tap();
    await expect(button(label)).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.cmp-board [data-shoe="shoes_rainbow_boot_p05"]').first()).toBeAttached();
  }
  const slider = page.getByLabel('动作相位', { exact: true });
  await button('归零').tap();
  await expect(slider).toHaveValue('0');
  await button('上一帧').tap();
  await expect(slider).toHaveValue('31');
  await button('下一帧').tap();
  await expect(slider).toHaveValue('0');
  await button('0.25×').tap();
  await page.getByRole('link', { name: '录制男孩' }).tap();
  await expect(page.locator('html')).toHaveAttribute('data-lab', 'ready');
  await expect(page.getByLabel('角色', { exact: true })).toHaveValue('boy');
  await expect(page.getByLabel('动作', { exact: true })).toHaveValue('skip');
  await expect(page.getByLabel('速度', { exact: true })).toHaveValue('0.25');
  await expect(page.locator('section[data-lab] [data-shoe="shoes_rainbow_boot_p05"]').first()).toBeAttached();
});

async function openSandbox(page: Page) {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 120_000));
  expect(page.viewportSize()).toEqual({ width: 1180, height: 820 });
  await page.goto(SUB + 'lab/?mode=sandbox');
  await expect(page.locator('html')).toHaveAttribute('data-lab', 'ready');
  await expect(page.locator('#app')).toHaveAttribute('data-lab-view', 'sandbox');
  await expect(page.locator('[data-sandbox-stage]')).toBeVisible();
}

function step(page: Page, frames = 0, dt = 25) {
  return page.evaluate(({ frames, dt }) => {
    const sandbox = (window as LabWindow).motionLab.sandbox!;
    return frames ? sandbox.stepFrames(frames, dt) : sandbox.getState();
  }, { frames, dt });
}

// 输入必须经过真实 click 与双击识别，桥只负责定步推进和只读快照。
async function touch(page: Page, x: number, y: number, double = false) {
  const p = await page.locator('[data-sandbox-stage]').evaluate((el, point) => {
    const loc = new DOMPoint(point.x, point.y).matrixTransform((el as SVGSVGElement).getScreenCTM()!);
    return { x: loc.x, y: loc.y };
  }, { x, y });
  await page.touchscreen.tap(p.x, p.y);
  if (double) await page.touchscreen.tap(p.x, p.y);
}

/** 在同一轮页面执行中按帧读脚点，既不漏掉穿障帧，也不依赖宿主机刷帧速度。 */
function trace(page: Page, target: Target, frames: number, dt = 25) {
  return page.evaluate(({ target, frames, dt }) => {
    const sandbox = (window as LabWindow).motionLab.sandbox!;
    const route = [sandbox.getState().actors[target]];
    const surfaces = new Set<string>();
    for (let n = 0; n < frames; n++) {
      const actor = sandbox.stepFrames(1, dt).actors[target];
      route.push(actor);
      for (const print of document.querySelectorAll<SVGGElement>('.footprint[data-actor="' + target + '"]')) {
        if (print.style.display !== 'none') surfaces.add(print.dataset.surface!);
      }
    }
    return { route, surfaces: [...surfaces], end: route[route.length - 1] };
  }, { target, frames, dt });
}

function rectClearance(p: Point, x: number, y: number, width: number, height: number) {
  return Math.hypot(Math.max(0, x - p.x, p.x - x - width), Math.max(0, y - p.y, p.y - y - height));
}

test('步态花园 · 实际单击走、双击升级小跑、绕长椅与脚印 @motion-lab', async ({ page }, info) => {
  await openSandbox(page);
  const initial = await step(page);
  expect(initial).toMatchObject({ control: 'player', formation: 'all', autoRun: true, outfit: 'boy' });
  const boy = page.locator('[data-sandbox-actor="player"]');
  await expect(boy.locator('.rig-arm[data-body="boy"]').first()).toBeAttached();
  await expect(boy.locator('.rig-pants[data-kind="shorts"]:visible').first()).toBeVisible();
  await expect(boy.locator('[data-shoe="shoes_low_runner"]:visible').first()).toBeVisible();
  await expect(page.locator('[data-sandbox-actor]')).toHaveCount(5);
  const controls = await page.locator('.lab-tools :is(button,select), button[data-lab-tab]').evaluateAll(elements =>
    elements.map(el => ({ label: el.textContent, width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height })));
  expect(controls.length).toBe(14);
  expect(controls.filter(c => c.width < 44 || c.height < 44)).toEqual([]);
  await control(page, 'autoRun').tap();
  expect((await step(page)).autoRun).toBe(false);
  await touch(page, 860, 390);
  const walking = await step(page, 64);
  expect(walking.actors.player).toMatchObject({ moving: true, facing: 'right', gait: 'walk', surface: 'paving' });
  expect(walking.actors.player.footfalls).toBeGreaterThan(0);
  expect(walking.supportFootSlipPct).not.toBeNull();
  expect(walking.supportFootSlipPct!).toBeLessThan(8);
  expect(walking.cadenceHz).toBeGreaterThan(0);
  expect(walking.kneeDeg!.left).toBeGreaterThan(0);
  expect(walking.kneeDeg!.right).toBeGreaterThan(0);
  await expect(page.locator('[data-sandbox-metrics]')).toHaveText(/走 [\d.]+ Hz.*滑步 [\d.]+%.*膝 L\d+° R\d+°/);
  await expect(page.locator('.footprint[data-actor="player"][data-surface="paving"]:visible').first()).toBeVisible();
  await shot(page, info, 'person-side-walk');
  const arrived = await step(page, 220, 40);
  expect(arrived.actors.player.moving).toBe(false);
  expect(Math.hypot(arrived.actors.player.x - 860, arrived.actors.player.y - 390)).toBeLessThan(3);
  expect(arrived.svgRebuilds).toBe(0);

  await touch(page, 180, 200, true);
  const { route, surfaces, end } = await trace(page, 'player', 340);
  expect(route.some(p => p.gait === 'run' && p.moving)).toBe(true);
  expect(route.some(p => p.x >= 220 && p.x <= 340)).toBe(true);
  expect(Math.min(...route.map(p => rectClearance(p, 220, 250, 120, 40)))).toBeGreaterThanOrEqual(HUMANOID_RADIUS - .01);
  expect(Math.min(...route.map(p => Math.hypot(p.x - 590, p.y - 260)))).toBeGreaterThanOrEqual(44 + HUMANOID_RADIUS - .01);
  expect(end).toMatchObject({ moving: false, surface: 'grass' });
  expect(Math.hypot(end.x - 180, end.y - 200)).toBeLessThan(3);
  expect(surfaces).toContain('grass');
  expect((await step(page)).svgRebuilds).toBe(0);
  await shot(page, info, 'bench-detour');
});

test('步态花园 · 实触与键盘四向走速一致，跑速横向 110% 纵向 100%，步频一致 @motion-lab', async ({ page }) => {
  await page.clock.install();
  await openSandbox(page);
  await control(page, 'formation').selectOption('none');
  await control(page, 'autoRun').tap();
  // 暂停页面自走帧，方向键短目标与触控寻路仍走各自真实输入。留出双击升速时间后取相同的观测窗。
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  const routes = [
    ['right', 'ArrowRight', 940, 390], ['left', 'ArrowLeft', 75, 390],
    ['down', 'ArrowDown', 380, 625], ['up', 'ArrowUp', 380, 170],
  ] as const;
  for (const [facing, key, x, y] of routes) for (const gait of ['walk', 'run'] as const) {
    const run = gait === 'run';
    for (const input of ['keyboard', 'touch']) {
      await action(page, 'reset').tap();
      if (input === 'touch') await touch(page, x, y, run);
      else {
        if (run) await page.keyboard.down('Shift');
        await page.keyboard.down(key);
      }
      const start = (await step(page, 12, 16)).actors.player;
      const end = await step(page, 32, 16);
      if (input === 'keyboard') {
        await page.keyboard.up(key);
        if (run) await page.keyboard.up('Shift');
      }
      const player = end.actors.player;
      const label = `${input} ${facing} ${gait}`;
      expect(player, label).toMatchObject({ moving: true, gait, facing });
      const speed = Math.hypot(player.x - start.x, player.y - start.y) / .512;
      const horizontal = facing === 'right' || facing === 'left';
      expect(speed, label).toBeCloseTo(run ? 192 * (horizontal ? DEFAULT_RUN_X : 1) : 60, 2);
      expect(end.cadenceHz, label).toBeCloseTo(run ? RUN_CADENCE : 60 / 25, 3);
      expect(end.svgRebuilds, label).toBe(0);
    }
  }
  await page.clock.resume();
});

function sidePose(page: Page) {
  const view = page.locator('[data-sandbox-actor="player"] .dir-side-right');
  return view.evaluate(el => {
    const read = (selector: string, attr: string) => Array.from(el.querySelectorAll(selector), n => n.getAttribute(attr));
    return {
      wrists: read('.layer-hand[data-hand]', 'transform'),
      sleeves: read('.rig-sleeve-stroke', 'd'),
      legs: read('.rig-thigh,.rig-shin,.rig-foot', 'transform'),
    };
  });
}

// 从相同起点推进至同一帧，比较真实手掌、袖片和腿部 SVG，不以滑杆读数代替画面变化。
async function armSample(page: Page, gait: 'walk' | 'run') {
  await action(page, 'reset').tap();
  if (gait === 'run') await page.keyboard.down('Shift');
  await page.keyboard.down('ArrowRight');
  const state = await step(page, 20, 20);
  await page.keyboard.up('ArrowRight');
  if (gait === 'run') await page.keyboard.up('Shift');
  const player = state.actors.player;
  expect(player).toMatchObject({ gait, facing:'right', moving:true, blend:1 });
  expect(player.x - 380).toBeCloseTo((gait === 'run' ? ACTOR_JOG_SPEED * DEFAULT_RUN_X : 60) * .4, 3);
  expect(state.svgRebuilds).toBe(0);
  const svg = await sidePose(page);
  expect(svg.wrists).toHaveLength(2);
  expect(svg.sleeves.length).toBeGreaterThan(0);
  expect(svg.legs).toHaveLength(6);
  return svg;
}

test('步态花园 · 走跑摆臂分别调节、保留并恢复默认 @motion-lab', async ({ page }, info) => {
  await page.clock.install();
  await openSandbox(page);
  await control(page, 'formation').selectOption('none');
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  const walk = control(page, 'walkArmPct'), run = control(page, 'runArmPct');
  const panel = action(page, 'armPanel'), close = action(page, 'armClose');
  const defaults = { walkArmPct:65, runArmPct:100 };
  expect(await step(page)).toMatchObject(defaults);
  const baseWalk = await armSample(page, 'walk');
  const baseRun = await armSample(page, 'run');
  await panel.tap();
  await expect(panel).toHaveAttribute('aria-expanded', 'true');
  for (const slider of [walk, run]) {
    await expect(slider).toBeVisible();
    await expect(slider).toHaveAttribute('type', 'range');
    await expect(slider).toHaveAttribute('min', '0');
    await expect(slider).toHaveAttribute('max', '120');
    await expect(slider).toHaveAttribute('step', '1');
  }
  await expect(walk).toHaveValue('65');
  await expect(run).toHaveValue('100');
  await walk.press('Home');
  await walk.press('ArrowRight');
  await expect(walk).toHaveValue('1');
  await expect(page.locator('[data-sandbox-value="walkArmPct"]')).toHaveText('1%');
  await walk.press('Home');
  expect(await step(page)).toMatchObject({ walkArmPct:0, runArmPct:100 });
  expect(await sidePose(page)).toEqual(baseRun);
  await close.tap();
  await expect(walk).toBeHidden();
  const stillWalk = await armSample(page, 'walk');
  expect(stillWalk.wrists).not.toEqual(baseWalk.wrists);
  expect(stillWalk.sleeves).not.toEqual(baseWalk.sleeves);
  expect(stillWalk.legs).toEqual(baseWalk.legs);
  expect(await armSample(page, 'run')).toEqual(baseRun);

  await panel.tap();
  await expect(walk).toHaveValue('0');
  const before = await step(page);
  await run.press('End');
  await expect(run).toHaveValue('120');
  await expect(page.locator('[data-sandbox-value="runArmPct"]')).toHaveText('120%');
  expect(await step(page)).toMatchObject({
    walkArmPct:0, runArmPct:120, actors:before.actors, timeMs:before.timeMs, svgRebuilds:0,
  });
  const liveRun = await sidePose(page);
  await shot(page, info, 'arm-panel');
  await close.tap();
  const largeRun = await armSample(page, 'run');
  expect(liveRun).toEqual(largeRun);
  expect(largeRun.wrists).not.toEqual(baseRun.wrists);
  expect(largeRun.sleeves).not.toEqual(baseRun.sleeves);
  expect(largeRun.legs).toEqual(baseRun.legs);
  expect(await armSample(page, 'walk')).toEqual(stillWalk);

  await page.locator('button[data-lab-tab="capture"]').tap();
  await page.locator('button[data-lab-tab="sandbox"]').tap();
  expect(await step(page)).toMatchObject({ walkArmPct:0, runArmPct:120 });
  await control(page, 'formation').selectOption('none');
  await panel.tap();
  await expect(walk).toHaveValue('0');
  await expect(run).toHaveValue('120');
  await action(page, 'armReset').tap();
  await expect(walk).toHaveValue('65');
  await expect(run).toHaveValue('100');
  expect(await step(page)).toMatchObject(defaults);
  await close.tap();
  expect(await armSample(page, 'walk')).toEqual(baseWalk);
  expect(await armSample(page, 'run')).toEqual(baseRun);
  await page.clock.resume();
});

// 每段都从当前相位继续。160ms 内不到一个步态周期，跨过 1 时只需补回一次。
async function checkRunWindow(page: Page, facing: 'right' | 'down', pct: number) {
  const start = await step(page);
  const end = await step(page, 8, 20);
  const from = start.actors.player, to = end.actors.player;
  const elapsed = (end.timeMs - start.timeMs) / 1000;
  expect(elapsed).toBeCloseTo(.16, 6);
  expect(to).toMatchObject({ moving:true, gait:'run', facing });
  expect(Math.hypot(to.x - from.x, to.y - from.y) / elapsed).toBeCloseTo(192 * pct / 100, 2);
  expect(end.cadenceHz).toBeCloseTo(RUN_CADENCE, 3);
  expect((to.phase - from.phase + 1) % 1).toBeCloseTo(RUN_CADENCE * elapsed / 2, 4);
  expect(end.svgRebuilds).toBe(0);
}

test('步态花园 · 横纵跑速独立实时生效，保持步频和走速，可恢复默认 @motion-lab', async ({ page }) => {
  await page.clock.install();
  await openSandbox(page);
  await control(page, 'formation').selectOption('none');
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  const defaults = { walkArmPct:65, runArmPct:100, runXPct:110, runYPct:100 };
  const x = control(page, 'runXPct'), y = control(page, 'runYPct');
  const panel = action(page, 'armPanel'), close = action(page, 'armClose');
  await panel.tap();
  expect(await step(page)).toMatchObject(defaults);
  for (const slider of [x,y]) {
    await expect(slider).toBeVisible();
    await expect(slider).toHaveAttribute('type', 'range');
    await expect(slider).toHaveAttribute('min', '80');
    await expect(slider).toHaveAttribute('max', '130');
    await expect(slider).toHaveAttribute('step', '1');
  }
  await expect(x).toHaveValue('110');
  await expect(y).toHaveValue('100');
  await x.press('ArrowRight');
  await expect(x).toHaveValue('111');
  await x.press('ArrowLeft');
  await page.keyboard.down('Shift');
  await page.keyboard.down('d');
  await step(page, 12, 16);
  await checkRunWindow(page, 'right', 110);
  const before = await step(page);
  await x.press('End');
  await expect(page.locator('[data-sandbox-value="runXPct"]')).toHaveText('130%');
  expect(await step(page)).toMatchObject({ ...defaults, runXPct:130, timeMs:before.timeMs, actors:before.actors });
  await checkRunWindow(page, 'right', 130);
  await y.press('Home');
  await expect(page.locator('[data-sandbox-value="runYPct"]')).toHaveText('80%');
  await checkRunWindow(page, 'right', 130);
  await page.keyboard.up('d');
  await page.keyboard.up('Shift');
  await close.tap();
  await page.locator('button[data-lab-tab="capture"]').tap();
  await page.locator('button[data-lab-tab="sandbox"]').tap();
  expect(await step(page)).toMatchObject({ ...defaults, runXPct:130, runYPct:80 });
  await control(page, 'formation').selectOption('none');

  // 非默认跑速不改变步行速度。
  await armSample(page, 'walk');
  await action(page, 'reset').tap();
  await touch(page, 380, 625, true);
  await step(page, 12, 16);
  await panel.tap();
  await checkRunWindow(page, 'down', 80);
  await x.press('Home');
  await checkRunWindow(page, 'down', 80);
  await y.press('End');
  expect(await step(page)).toMatchObject({ ...defaults, runXPct:80, runYPct:130 });
  await checkRunWindow(page, 'down', 130);
  await action(page, 'armReset').tap();
  await expect(x).toHaveValue('110');
  await expect(y).toHaveValue('100');
  expect(await step(page)).toMatchObject(defaults);
  await checkRunWindow(page, 'down', 100);
  await close.tap();
  await armSample(page, 'run');
  await page.clock.resume();
});

test('步态花园 · 键盘移停、慢放、服装与快捷路线 @motion-lab', async ({ page }, info) => {
  await openSandbox(page);
  await control(page, 'speed').selectOption('0.25');
  await control(page, 'overlay').tap();
  await expect(page.locator('[data-sandbox-grid]')).not.toHaveAttribute('opacity', '0');
  await page.keyboard.down('Shift');
  await page.keyboard.down('d');
  const { route } = await trace(page, 'player', 20, 40);
  expect(route.at(-1)).toMatchObject({ gait: 'run', moving: true, facing: 'right' });
  expect(route.at(-1)!.x - route[0].x).toBeCloseTo(ACTOR_JOG_SPEED * DEFAULT_RUN_X * .2, 1);
  await page.keyboard.up('d');
  await page.keyboard.up('Shift');
  const stopped = await step(page, 20, 40);
  expect(stopped).toMatchObject({ speed: .25, overlay: true, actors: { player: { moving: false, blend: 0 } } });
  await page.keyboard.press('Space');
  await page.keyboard.down('ArrowDown');
  const skipping = await step(page, 24, 40);
  expect(skipping.actors.player).toMatchObject({ gait: 'skip', moving: true, facing: 'down' });
  expect(skipping.actors.player.y).toBeGreaterThan(stopped.actors.player.y);
  await page.keyboard.up('ArrowDown');
  await page.keyboard.press('Space');
  await control(page, 'speed').selectOption('1');
  await action(page, 'reset').tap();
  expect((await step(page)).actors.player).toMatchObject({ x: 380, y: 390, moving: false });
  await action(page, 'roundtrip').tap();
  for (const preset of ['jeans', 'shorts', 'boy', 'barefoot', 'dress', 'shortDress'] as const) {
    await control(page, 'outfit').selectOption(preset);
    expect((await step(page, 6)).outfit).toBe(preset);
    const actor = page.locator('[data-sandbox-actor="player"]');
    await expect(actor).toHaveAttribute('data-actor-scale', String(LAB_GAIT_SCALE));
    await expect(actor.locator('.char-art')).toHaveAttribute('transform', actorArtTransform({ ...WORLD_HUMAN_FRAME, scale: LAB_GAIT_SCALE }));
    await expect(actor.locator('[transform*="NaN"]')).toHaveCount(0);
    if (preset === 'jeans') {
      await expect(page.locator('[data-sandbox-actor="player"] .rig-pants:visible').first()).toBeVisible();
      await shot(page, info, 'jeans-side-walk');
    }
  }
  const trip = await trace(page, 'player', 470, 50);
  expect(Math.max(...trip.route.map(p => p.x))).toBeGreaterThan(970);
  expect(trip.end).toMatchObject({ moving: false });
  expect(Math.hypot(trip.end.x - 380, trip.end.y - 390)).toBeLessThan(3);
  await action(page, 'detour').tap();
  expect((await step(page, 12)).actors.player).toMatchObject({ moving: true, gait: 'run' });
});

// 读真实前臂在自身坐标系中的腕点，避免把角色位移、躯干起伏或镜像手掌误当作摆臂。
function backArmMotion(page: Page) {
  return page.locator('[data-sandbox-actor="player"] .dir-up').evaluate(view => {
    const lab = (window as LabWindow).motionLab.sandbox!;
    const torso = view.querySelector('.rig-torso')!;
    const hair = torso.querySelector<SVGGElement>(':scope > .layer-back-hair')!;
    const mirrors = torso.querySelector(':scope > .layer-back-palms');
    const body = torso.querySelector('.layer-back-body')!;
    const skirt = body.querySelector<SVGGElement>('.rig-skirt');
    const arms = [...body.querySelectorAll<SVGPathElement>('.rig-arm > path[data-seg="fore"]:not(.rig-sleeve-stroke)')];
    const wrists = arms.map(() => [] as number[]);
    const sways = new Set<string | null>();
    const hairBox = hair.getBBox();
    const legs = view.querySelector('.rig-legs')!;
    const sources = [...view.querySelectorAll('[data-back-source]')];
    const before = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    const clipRect = (el: Element) => view.querySelector<SVGRectElement>(
      el.getAttribute('clip-path')!.slice(4, -1) + ' > rect',
    )!;
    const layers = ['left', 'right'].map(side => {
      const layer = (depth: string) => view.querySelector<SVGGElement>(`[data-back-depth="${depth}"][data-hand-side="${side}"]`)!;
      const far = layer('far'), near = layer('near');
      const palm = view.querySelector(`.layer-hand[data-hand="${side}"]`)!;
      const arm = body.querySelector(`.rig-arm[data-limb="${side === 'left' ? 'a' : 'b'}"]`)!;
      const uses = (group: Element, node: Element) => node.id && group.querySelector(`use[href="#${node.id}"]`);
      const linked = Boolean(uses(far, palm) && uses(near, palm) && uses(far, arm)
        && uses(near, arm.querySelector('path[data-seg="fore"]')!));
      return { side, far, near, farClip: clipRect(far), nearClip: clipRect(near), linked };
    });
    const ordered = layers.every(({ far, near }) => before(far, legs) && before(legs, body)
      && before(body, near) && before(near, hair)) && (!mirrors || before(mirrors, hair));
    const shown = (el: Element) => getComputedStyle(el).display !== 'none';
    const phases = new Set<string>();
    const errors = new Set<string>();
    // 60 Hz 连续 900ms 覆盖完整步行周期和接近两个跑步周期，仍在花园上边界以内。
    for (let i = 0; i < 54; i++) {
      lab.stepFrames(1, 1000 / 60);
      if (skirt) sways.add(skirt.getAttribute('transform'));
      arms.forEach((arm, index) => wrists[index].push(arm.getPointAtLength(arm.getTotalLength()).y));
      if (sources.some(shown) || (mirrors && shown(mirrors))) errors.add('原手臂或长发镜像重复绘制');
      const positions = layers.map(({ side, far, near, farClip, nearClip }) => {
        const behind = shown(far), inFront = shown(near);
        if (!behind && !inFront) errors.add(`${side} 两层同时消失`);
        if (behind && inFront) {
          // 过体侧时两层同时显示，裁切边界必须相接，避免前臂断开或重影。
          const [a, b] = [farClip, nearClip].sort((x, y) => x.x.baseVal.value - y.x.baseVal.value);
          if (a.getAttribute('transform') !== b.getAttribute('transform')
            || Math.abs(a.x.baseVal.value + a.width.baseVal.value - b.x.baseVal.value) > .01) errors.add(`${side} 裁切错位`);
          return 'split';
        }
        if ((behind ? farClip : nearClip).x.baseVal.value !== 0) errors.add(`${side} 单层仍被裁切`);
        return behind ? 'far' : 'near';
      });
      phases.add(positions.join('/'));
    }
    return {
      ordered, linked: layers.every(layer => layer.linked), phases: [...phases], errors: [...errors],
      sourceCount: view.querySelectorAll('[data-back-source] > :is(.rig-arm, .layer-hand)').length,
      hairToWaist: skirt ? hairBox.y + hairBox.height - skirt.getBBox().y : null,
      mirrorCount: mirrors?.querySelectorAll('.layer-back-palm').length ?? 0,
      sways: sways.size,
      wristTravel: wrists.map(ys => Math.max(...ys) - Math.min(...ys)),
    };
  });
}

// 掌心轮廓来自隐藏的原图，实际姿态来自远层 <use>。用裙摆填充区采样，避免拿透明的包围盒角当露出的掌缘。
async function checkPalmCoverage(back: Locator, label: string) {
  const coverage = await back.evaluate(view => {
    const skirt = view.querySelector<SVGPathElement>('.rig-skirt path')!;
    const screenToSkirt = skirt.getScreenCTM()!.inverse();
    return ['left', 'right'].map(side => {
      const palm = view.querySelector<SVGGElement>(`.layer-hand[data-hand="${side}"]`)!;
      const copy = view.querySelector<SVGUseElement>(`[data-back-depth="far"] use[href="#${palm.id}"]`)!;
      let toSkirt = screenToSkirt.multiply(copy.getScreenCTM()!);
      for (const transform of palm.transform.baseVal) toSkirt = toSkirt.multiply(transform.matrix);
      const contour = palm.querySelector('path')!;
      const length = contour.getTotalLength();
      let covered = 0;
      const count = 48;
      for (let i = 0; i < count; i++) {
        const point = contour.getPointAtLength(length * (i + .5) / count).matrixTransform(toSkirt);
        if (skirt.isPointInFill(point)) covered++;
      }
      return { side, covered, exposed: count - covered };
    });
  });
  for (const { side, covered, exposed } of coverage) {
    expect(covered, `${label} · ${side} 裙摆遮住部分手掌`).toBeGreaterThan(1);
    expect(exposed, `${label} · ${side} 裙摆外露出掌缘`).toBeGreaterThan(1);
  }
}

// 仅短发裙装站定时垂手置于裙后。长发、短裤仍回到纸娃娃原始层。
async function checkBackLayers(back: Locator, preset: SandboxOptions['outfit'], label: string) {
  const layers = await back.evaluate(view => {
    const shown = (selector: string) => [...view.querySelectorAll(selector)].filter(node =>
      getComputedStyle(node).display !== 'none' && node.getBoundingClientRect().width > 0);
    const far = shown('[data-back-depth="far"]');
    const skirt = view.querySelector('.rig-skirt');
    const clothing = skirt ?? view.querySelector('.rig-legs')!;
    const hair = view.querySelector('.layer-back-hair')!;
    const mirrors = view.querySelector('.layer-back-palms');
    const before = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    return {
      sides: far.map(el => el.getAttribute('data-hand-side')).sort(),
      behind: far.every(el => before(el, clothing) && !el.hasAttribute('transform')),
      hairOnTop: before(clothing, hair) && (!mirrors || before(mirrors, hair)),
      near: shown('[data-back-depth="near"]').length,
      sources: shown('[data-back-source]').length,
      mirrors: shown('.layer-back-palms').length,
      skirt: shown('.rig-skirt').length,
    };
  });
  const draped = preset === 'shortDress';
  expect(layers, label).toMatchObject({
    sides: draped ? ['left', 'right'] : [], behind:true, hairOnTop:true, near:0,
    sources: draped ? 0 : 4, mirrors: preset === 'dress' ? 1 : 0,
    skirt: preset === 'boy' ? 0 : 1,
  });
}

// 从松键后的第一帧看到 blend 首次归零，防止仅在收势末帧闪出正面鞋带。
async function checkBackStop(page: Page, info: TestInfo, preset: SandboxOptions['outfit'], gait: 'walk' | 'run') {
  const label = `${preset}-back-${gait}`;
  const back = page.locator('[data-sandbox-actor="player"] .dir-up');
  const frames = await back.evaluate(view => {
    const lab = (window as LabWindow).motionLab.sandbox!;
    const feet = [...view.querySelectorAll('.rig-foot')];
    const visible = (selector: string) => feet.filter(foot => {
      const layer = foot.querySelector(selector)!;
      return getComputedStyle(layer).display !== 'none' && layer.getBoundingClientRect().width > 0;
    }).length;
    const samples = [];
    for (let i = 0; i < 18; i++) {
      const { blend, moving, facing } = lab.stepFrames(1, 1000 / 60).actors.player;
      samples.push({ blend, moving, facing, heels: visible('[data-shoe-view="heel"]'),
        soles: visible('[data-shoe-view="sole"]'), fronts: visible('.layer-shoe') });
      if (!blend) break;
    }
    return samples;
  });
  expect(frames[0].blend, label).toBeGreaterThan(0);
  for (const frame of frames) expect(frame, label).toMatchObject({ moving:false, facing:'up', heels:2, fronts:0 });
  expect(frames.at(-2)?.soles, label).toBe(0);
  expect(frames.at(-1), label).toMatchObject({ blend:0, soles:0 });
  await checkBackLayers(back, preset, label);
  const idle = await step(page, 30, 1000 / 60);
  expect(idle, label).toMatchObject({ actors:{ player:{ moving:false, facing:'up', blend:0 } } });
  await checkBackLayers(back, preset, label);
  if (preset === 'shortDress') await checkPalmCoverage(back, label);
  await expect(back.locator('[data-shoe-view="heel"]:visible')).toHaveCount(2);
  await expect(back.locator('.layer-shoe:visible')).toHaveCount(0);
  await expect(back.locator('[data-shoe-view="sole"]:visible')).toHaveCount(0);
  await shot(page, info, label + '-stop');
}

test('步态花园 · 背视走跑双臂交替越过衣身与裙裤，长发遮挡时不出现重影，停步仍露鞋跟 @motion-lab', async ({ page }, info) => {
  await page.clock.install();
  await openSandbox(page);
  await control(page, 'formation').selectOption('none');
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  const outfit = control(page, 'outfit');
  await expect(outfit.locator('option[value="dress"]')).toHaveText('长发 · 裙装');
  await expect(outfit.locator('option[value="shortDress"]')).toHaveText('短发 · 裙装');
  for (const preset of ['shortDress', 'dress', 'boy'] as const) {
    await outfit.selectOption(preset);
    // 部分发型只有背面短发，侧视会回退成长发。用可见侧身的发梢与裙腰做独立校验。
    if (preset !== 'boy') {
      await action(page, 'reset').tap();
      const side = page.locator('[data-sandbox-actor="player"] .dir-side-right');
      await expect(side.locator('.rig-hair')).toBeVisible();
      const sideShort = await side.evaluate(view => {
        const hair = view.querySelector<SVGGElement>('.rig-hair')!.getBBox();
        return hair.y + hair.height < view.querySelector<SVGGElement>('.rig-skirt')!.getBBox().y;
      });
      expect(sideShort).toBe(preset === 'shortDress');
    }
    for (const gait of ['walk', 'run'] as const) {
      await action(page, 'reset').tap();
      if (gait === 'run') await page.keyboard.down('Shift');
      await page.keyboard.down('ArrowUp');
      const start = await step(page, 14, 20);
      expect(start).toMatchObject({ outfit:preset, actors:{ player:{ moving:true, facing:'up', gait } } });
      const back = page.locator('[data-sandbox-actor="player"] .dir-up');
      if (preset === 'boy') {
        await expect(back.locator('.rig-pants[data-kind="shorts"]')).toHaveCount(2);
        await expect(back.locator('.rig-sleeve-stroke[data-seg="upper"]').first()).toBeAttached();
      } else await expect(back.locator('.rig-skirt')).toBeVisible();
      const motion = await backArmMotion(page);
      const end = await step(page);
      expect(end.actors.player.y).toBeLessThan(start.actors.player.y);
      expect(end.svgRebuilds).toBe(start.svgRebuilds);
      expect(motion, `${preset} · ${gait}`).toMatchObject({
        ordered: true, linked: true, sourceCount: 4, errors: [], phases: expect.arrayContaining(['near/far', 'far/near']),
      });
      if (preset !== 'boy') expect(motion.sways).toBeGreaterThan(2);
      expect(motion.wristTravel).toHaveLength(2);
      for (const dy of motion.wristTravel) expect(dy).toBeGreaterThan(1);
      if (preset === 'shortDress') {
        expect(motion.hairToWaist).toBeLessThan(0);
        expect(motion.mirrorCount).toBe(0);
      } else if (preset === 'dress') {
        expect(motion.hairToWaist).toBeGreaterThan(0);
        expect(motion.mirrorCount).toBe(2);
      }
      await shot(page, info, `${preset}-back-${gait}`);
      await page.keyboard.up('ArrowUp');
      if (gait === 'run') await page.keyboard.up('Shift');
      await checkBackStop(page, info, preset, gait);
    }
  }
  await page.clock.resume();
});

test('步态花园 · 四宠亲控、鸭子陆游迟滞和水花、玩家挡岸 @motion-lab', async ({ page }, info) => {
  await openSandbox(page);
  for (const pet of ['cat', 'dog', 'rabbit'] as const) {
    await action(page, 'reset').tap();
    await control(page, 'control').selectOption(pet);
    const start = (await step(page)).actors[pet];
    await touch(page, 100, start.y);
    const state = await step(page, 16);
    expect(state.control).toBe(pet);
    expect(state.actors[pet]).toMatchObject({ gait: 'walk', moving: true, facing: 'left', swimming: false });
    expect(state.actors[pet].x).toBeLessThan(start.x);
    await shot(page, info, pet + '-side-walk');
  }
  await action(page, 'reset').tap();
  // 选择器保留原生数字检索，快捷键在焦点离开选择器后生效。
  await action(page, 'reset').focus();
  await page.keyboard.press('5');
  expect((await step(page)).control).toBe('duck');
  await touch(page, 920, 540);
  expect((await step(page, 12)).actors.duck).toMatchObject({ moving: true, swimming: false });
  await shot(page, info, 'duck-waddle');
  // 游到池中途就审水花，不能等停稳后才查 650ms 的短时涟漪。
  const enter = await trace(page, 'duck', 70);
  const firstWet = enter.route.find(p => p.swimming)!;
  expect(firstWet.x).toBeGreaterThanOrEqual(796 + 6);
  expect(firstWet.x).toBeLessThan(807);
  expect(enter.end).toMatchObject({ swimming: true, surface: 'water', moving: true });
  expect(enter.end.splashes).toBeGreaterThan(0);
  await expect(page.locator('.water-splash[data-actor="duck"]:visible').first()).toBeVisible();
  await shot(page, info, 'duck-swimming');
  const afloat = (await step(page, 100)).actors.duck;
  expect(afloat).toMatchObject({ swimming: true, surface: 'water', moving: false });
  expect(Math.hypot(afloat.x - 920, afloat.y - 540)).toBeLessThan(3);
  await touch(page, 720, 520);
  const exit = await trace(page, 'duck', 170);
  const firstDry = exit.route.find(p => !p.swimming)!;
  expect(firstDry.x).toBeLessThan(792);
  expect(firstDry.x).toBeGreaterThan(786);
  expect(exit.end).toMatchObject({ swimming: false, surface: 'grass', moving: false });
  expect(Math.hypot(exit.end.x - 720, exit.end.y - 520)).toBeLessThan(3);
  await action(page, 'water').tap();
  expect((await step(page, 90)).actors.duck.swimming).toBe(true);
  await action(page, 'reset').tap();
  await control(page, 'control').selectOption('player');
  await touch(page, 920, 540);
  const shore = await trace(page, 'player', 320, 40);
  expect(shore.route.every(p => !p.swimming && p.surface !== 'water')).toBe(true);
  expect(Math.min(...shore.route.map(p => rectClearance(p, 780, 470, 280, 140)))).toBeGreaterThanOrEqual(HUMANOID_RADIUS - .01);
  expect(shore.end.moving).toBe(false);
  expect(rectClearance(shore.end, 780, 470, 280, 140)).toBeLessThan(45);
  await shot(page, info, 'player-pond-bank');
});

test('60 号采集 · 宠物调参保留真实档位，切换鸭泳时清除陆地覆盖 @motion-lab', async ({ page }) => {
  const lab = await openLab(page);
  await lab.setPlaying(false);
  await lab.setView({ facing: 'right' });
  const slider = (label: string) => page.locator('section[data-lab] input[aria-label="' + label + '"]');
  await lab.setWho('rabbit');
  await lab.setMode('run');
  await expect(slider('起伏')).toHaveValue(String(PET_FAMILIES_V2_PROFILES.rabbit[1].bob));
  await expect(slider('次级 Hz')).toBeDisabled();
  await lab.setWho('dog');
  await expect(slider('次级 Hz')).toHaveValue(String(petGaitTuningOf('dog', true).frequency));
  await expect(slider('次级 Hz')).toBeEnabled();
  await lab.setWho('duck');
  await lab.setMode('walk');
  await lab.setGait({ stride: 22 });
  expect((await lab.petObservation('right'))?.profileDistance).toBe(22);
  await lab.setMode('swim');
  await lab.seek(.25);
  await expect(slider('耳幅')).toBeDisabled();
  await expect(slider('尾幅')).toHaveValue(String(petGaitTuningOf('duck', false, true).tailAmplitude));
  const first = await lab.petObservation('right');
  expect(first?.profileDistance).toBe(DUCK_SWIM_PROFILE.distance);
  expect(first?.lifts[0]).toBeGreaterThan(0);
  expect(first?.lifts[1]).toBeLessThan(0);
  await lab.seek(.75);
  const second = await lab.petObservation('right');
  expect(second?.lifts[0]).toBeLessThan(0);
  expect(second?.lifts[1]).toBeGreaterThan(0);
  await lab.setMode('walk');
  expect((await lab.petObservation('right'))?.profileDistance).toBe(PET_FAMILIES_V2_PROFILES.duck[0].distance);
});

// 只计在途 RAF 和仍注册的监听器，转发原始浏览器调用，不替换为假时钟。
function observeBindings() {
  const frames = new Set<number>();
  const keys = { keydown: new Set<EventListenerOrEventListenerObject>(), keyup: new Set<EventListenerOrEventListenerObject>() };
  const schedule = window.requestAnimationFrame.bind(window), cancel = window.cancelAnimationFrame.bind(window);
  window.requestAnimationFrame = cb => {
    const id = schedule(time => { frames.delete(id); cb(time); });
    frames.add(id);
    return id;
  };
  window.cancelAnimationFrame = id => { frames.delete(id); cancel(id); };
  const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.addEventListener = function (type, fn, options) {
    if (this === window && fn && (type === 'keydown' || type === 'keyup')) keys[type].add(fn);
    add.call(this, type, fn, options);
  };
  EventTarget.prototype.removeEventListener = function (type, fn, options) {
    if (this === window && fn && (type === 'keydown' || type === 'keyup')) keys[type].delete(fn);
    remove.call(this, type, fn, options);
  };
  (window as LabWindow).labBindings = () => ({ frames: frames.size, keydown: keys.keydown.size, keyup: keys.keyup.size });
}

test('步态花园 · 独立采集入口和多次互切仅保留一个 RAF 与当前键盘监听 @motion-lab', async ({ page }) => {
  await page.addInitScript(observeBindings);
  await openSandbox(page);
  const bindings = () => page.evaluate(() => (window as LabWindow).labBindings());
  const sandbox = { frames: 1, keydown: 1, keyup: 1 };
  const capture = { frames: 1, keydown: 0, keyup: 0 };
  await expect.poll(bindings).toEqual(sandbox);
  for (let i = 0; i < 3; i++) {
    await page.locator('button[data-lab-tab="capture"]').tap();
    await expect(page.locator('#app')).toHaveAttribute('data-lab-view', 'capture');
    await expect.poll(bindings).toEqual(capture);
    const snapshot = await page.evaluate(() => {
      const lab = (window as LabWindow).motionLab;
      return { inactive: lab.sandbox === null, cadence: lab.telemetry().cadenceHz };
    });
    expect(snapshot.inactive).toBe(true);
    expect(Number.isFinite(snapshot.cadence)).toBe(true);
    await page.locator('button[data-lab-tab="sandbox"]').tap();
    await expect(page.locator('#app')).toHaveAttribute('data-lab-view', 'sandbox');
    await expect.poll(bindings).toEqual(sandbox);
    expect((await step(page)).control).toBe('player');
  }
  const autoCapture = await page.evaluate(() => {
    const lab = (window as LabWindow).motionLab;
    const cadence = lab.telemetry().cadenceHz;
    return { mode: document.getElementById('app')!.dataset.labView, inactive: lab.sandbox === null, cadence };
  });
  expect(autoCapture).toMatchObject({ mode: 'capture', inactive: true });
  expect(Number.isFinite(autoCapture.cadence)).toBe(true);
  await expect.poll(bindings).toEqual(capture);
  await openLab(page);
  expect(new URL(page.url()).searchParams.get('mode')).toBe('capture');
  await expect(page.locator('#app')).toHaveAttribute('data-lab-view', 'capture');
  await expect.poll(bindings).toEqual(capture);
});
