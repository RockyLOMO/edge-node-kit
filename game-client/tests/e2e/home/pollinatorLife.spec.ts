import type { Page } from '@playwright/test';
import { POLLINATOR_LINES } from '../../../src/core/voice/pollinator.mjs';
import type { PollinatorSpecies } from '../../../src/core/scene/ambient/pollinatorSim';
import {
  closeCelebrations,
  createCharacter,
  dismissGuide,
  expect,
  goHomeZone,
  gotoScene,
  lastClipAfter,
  openApp,
  SUB,
  test,
  waitForSceneCameraSettled,
} from '../helpers';

/** 在舞台可见且未被遮挡的热区内找到昆虫并返回热区中心 CSS 坐标（不传 species 时接受任意种类） */
async function findClickableInsect(
  page: Page,
  species?: PollinatorSpecies,
  timeoutMs = 20_000,
): Promise<{ x: number; y: number; id: string; species: PollinatorSpecies }> {
  const selector = species
    ? `[data-pollinator-layer="true"] [data-pollinator][data-species="${species}"]`
    : '[data-pollinator-layer="true"] [data-pollinator]';
  const probe = (sel: string) => {
    for (const el of Array.from(document.querySelectorAll(sel))) {
      const hit = el.querySelector('[data-pollinator-hit]');
      const r = hit?.getBoundingClientRect();
      if (!r || r.width < 10) continue;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (cx < 8 || cy < 8 || cx > window.innerWidth - 8 || cy > window.innerHeight - 8) continue;
      const top = document.elementFromPoint(cx, cy);
      if (top && (top === hit || el.contains(top))) {
        return {
          x: cx,
          y: cy,
          id: el.getAttribute('data-pollinator') ?? '',
          species: (el.getAttribute('data-species') === 'bee' ? 'bee' : 'butterfly') as PollinatorSpecies,
        };
      }
    }
    return null;
  };

  try {
    await expect.poll(() => page.evaluate(probe, selector).then((v) => v !== null).catch(() => false), { timeout: timeoutMs }).toBe(true);
  } catch {
    const diag = await page.evaluate((sel) => {
      const rows = Array.from(document.querySelectorAll(sel)).slice(0, 4).map((el) => {
        const hit = el.querySelector('[data-pollinator-hit]');
        const r = hit?.getBoundingClientRect();
        const cx = r ? Math.round(r.left + r.width / 2) : -1;
        const cy = r ? Math.round(r.top + r.height / 2) : -1;
        const stack = cx >= 0 && cy >= 0 ? document.elementsFromPoint(cx, cy).slice(0, 2).map((n) => n.tagName[0] + ':' + (n.getAttribute('class') ?? '').slice(0, 14)).join(',') : '';
        return `${el.getAttribute('data-pollinator')}@${cx},${cy}(${Math.round(r?.width ?? 0)},${(el as SVGGElement).style.display ? 'hid' : 'vis'})[${stack}]`;
      });
      const vb = document.querySelector('.town-2d-svg, svg.room-canvas')?.getAttribute('viewBox');
      return `sel=${document.querySelectorAll(sel).length} vb=${vb} ${rows.join(' | ')}`;
    }, selector);
    throw new Error(diag);
  }
  const found = await page.evaluate(probe, selector);
  expect(found, `expected clickable insect matching ${selector}`).not.toBeNull();
  return found!;
}

/** 读取某只昆虫在 transform 里的当前世界坐标 */
async function insectWorldPos(page: Page, id: string): Promise<{ x: number; y: number }> {
  return page.evaluate((pid) => {
    const el = document.querySelector(`[data-pollinator="${pid}"]`);
    const m = /translate\(\s*([-\d.]+)[\s,]+([-\d.]+)/.exec(el?.getAttribute('transform') ?? '');
    if (!m) throw new Error('No transform on pollinator ' + pid);
    return { x: Number(m[1]), y: Number(m[2]) };
  }, id);
}

/** 用图层 group 的原生 getScreenCTM 把昆虫局部坐标精确换算为客户端屏幕坐标（不假设 viewBox/aspect 手算比例） */
async function insectScreenPoint(page: Page, id: string): Promise<{ x: number; y: number } | null> {
  const local = await insectWorldPos(page, id);
  return page.evaluate(({ lx, ly, pid }) => {
    const el = document.querySelector(`[data-pollinator="${pid}"]`) as SVGGElement | null;
    const layer = el?.closest('[data-pollinator-layer="true"]') as SVGGElement | null;
    if (!el || !layer || typeof layer.getScreenCTM !== 'function') return null;
    const ctm = layer.getScreenCTM();
    if (!ctm) return null;
    const p = new DOMPoint(lx, ly).matrixTransform(ctm);
    return { x: p.x, y: p.y };
  }, { lx: local.x, ly: local.y, pid: id });
}

/** 用真实指针拖拽平移小镇镜头（只移镜头、不走动）并实时轮询目标昆虫是否已可点击；找到立即返回 */
async function panTownCameraToClickable(page: Page, id: string, species: PollinatorSpecies): Promise<{ x: number; y: number; id: string; species: PollinatorSpecies } | null> {
  const world = '.town-2d-svg';
  for (let iter = 0; iter < 20; iter += 1) {
    try {
      const quick = await findClickableInsect(page, species, 350);
      if (quick.id === id) return quick;
    } catch { /* 该 id 还没进入可点击状态，继续用镜头把目标个体拉进视口 */ }

    const screenPt = await insectScreenPoint(page, id);
    const view = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    }, world);
    if (!screenPt || !view) break;
    const cx = view.left + view.width / 2;
    const cy = view.top + view.height / 2;
    let dx = cx - screenPt.x;
    let dy = cy - screenPt.y;
    if (Math.hypot(dx, dy) < 70) {
      await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
      try {
        const again = await findClickableInsect(page, species, 600);
        if (again.id === id) return again;
      } catch { /* 已居中但仍不可点时继续换轮重试 */ }
      continue;
    }

    const len = Math.hypot(dx, dy);
    const maxStep = Math.max(180, Math.min(view.width, view.height) * 0.55);
    if (len > maxStep) {
      dx = (dx / len) * maxStep;
      dy = (dy / len) * maxStep;
    }
    const safeL = view.left + view.width * 0.22;
    const safeR = view.left + view.width * 0.78;
    const safeT = view.top + view.height * 0.24;
    const safeB = view.top + view.height * 0.78;
    let startX = Math.max(safeL, Math.min(safeR, cx - dx * 0.5));
    let startY = Math.max(safeT, Math.min(safeB, cy - dy * 0.5));
    let endX = startX + dx;
    let endY = startY + dy;
    if (endX < safeL) { startX += safeL - endX; endX = safeL; }
    if (endX > safeR) { startX -= endX - safeR; endX = safeR; }
    if (endY < safeT) { startY += safeT - endY; endY = safeT; }
    if (endY > safeB) { startY -= endY - safeB; endY = safeB; }
    startX = Math.max(safeL, Math.min(safeR, startX));
    startY = Math.max(safeT, Math.min(safeB, startY));

    await page.mouse.move(startX, startY);
    await page.mouse.down();
    for (let k = 1; k <= 8; k += 1) {
      await page.mouse.move(startX + ((endX - startX) * k) / 8, startY + ((endY - startY) * k) / 8);
    }
    await page.mouse.up();
    await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
    try {
      const after = await findClickableInsect(page, species, 300);
      if (after.id === id) return after;
    } catch { /* 下一轮继续 */ }
  }
  await waitForSceneCameraSettled(page, world, 'viewBox').catch(() => {});
  try {
    const found = await findClickableInsect(page, species, 2000);
    return found.id === id ? found : found;
  } catch {
    return null;
  }
}

/** 找到指定种类的可见昆虫：先在当前镜头找；找不到就逐个把同种类个体用真实拖拽拉到视口中心点击 */
async function ensureClickableSpecies(page: Page, species: PollinatorSpecies): Promise<{ x: number; y: number; id: string; species: PollinatorSpecies }> {
  try {
    return await findClickableInsect(page, species, 3000);
  } catch { /* 当前镜头内暂无可点击目标 */ }
  const ids: string[] = await page.evaluate((sp) =>
    Array.from(document.querySelectorAll(`[data-pollinator-layer="true"] [data-pollinator][data-species="${sp}"]`))
      .map((el) => el.getAttribute('data-pollinator') ?? '').filter(Boolean), species);
  for (const id of ids) {
    const hit = await panTownCameraToClickable(page, id, species);
    if (hit) return hit;
  }
  return findClickableInsect(page, species, 5000);
}

function playerTranslate(page: Page): Promise<{ x: number; y: number } | null> {
  return page.evaluate(() => {
    const node = document.querySelector('[data-entity="player"]');
    const m = /translate\(\s*([-\d.]+)[\s,]+([-\d.]+)/.exec(node?.getAttribute('transform') ?? '');
    return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
  });
}

async function expectStationaryPlayer(page: Page, before: { x: number; y: number } | null): Promise<void> {
  expect(before).not.toBeNull();
  // 等若干真实渲染帧（非固定 ms sleep），若误触发点地寻路此时已产生位移
  await page.evaluate(() => new Promise<void>((resolve) => {
    let frames = 0;
    const step = () => {
      frames += 1;
      if (frames >= 14) resolve();
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }));
  const after = await playerTranslate(page);
  expect(after).not.toBeNull();
  expect(Math.hypot(after!.x - before!.x, after!.y - before!.y)).toBeLessThan(1.5);
}

function lineForAsset(assetId: string) {
  const clipId = assetId.replace(/^voice\.maisie\./, '');
  for (const lines of Object.values(POLLINATOR_LINES)) {
    const found = lines.find((l) => l.clipId === clipId);
    if (found) return found;
  }
  return null;
}

test.describe('Pollinator lifelike behavior & click-to-speak English (iPad 1180x820)', () => {
  test('yard bees and butterflies play Maisie English on click / Enter without making the player walk', async ({ page }) => {
    test.setTimeout(150_000);
    await openApp(page, `${SUB}?devClock=10:00`);
    await createCharacter(page, { nickname: '花间观察员', pet: /小猫|猫|Cat/i, petName: '咪咪' });
    await dismissGuide(page);
    await closeCelebrations(page);

    await goHomeZone(page, 'garden');
    await expect(page.locator('[data-pollinator-layer="true"]')).toBeVisible();

    for (const species of ['bee', 'butterfly'] as const) {
      const insect = await findClickableInsect(page, species);
      const before = await playerTranslate(page);
      const assetId = await lastClipAfter(page, async () => {
        await page.mouse.click(insect.x, insect.y);
      });
      const line = lineForAsset(assetId);
      expect(line, `click on ${species} plays one of its catalog Maisie clips, got ${assetId}`).toBeTruthy();
      expect(POLLINATOR_LINES[species].map((l) => l.clipId)).toContain(line!.clipId);

      const bubble = page.locator('.world-bubble[data-bubble-tag="pollinator"]');
      await expect(bubble).toBeVisible();
      await expect(bubble).toContainText(line!.en);
      await expectStationaryPlayer(page, before);
    }

    // 键盘 Enter 激活蜜蜂也播放对应 Maisie 录音
    const beeTarget = await findClickableInsect(page, 'bee');
    const beeNode = page.locator(`[data-pollinator="${beeTarget.id}"]`);
    await beeNode.focus();
    const kbAsset = await lastClipAfter(page, async () => {
      await page.keyboard.press('Enter');
    });
    const kbLine = lineForAsset(kbAsset);
    expect(kbLine, `Enter on bee plays Maisie bee clip, got ${kbAsset}`).toBeTruthy();
    expect(POLLINATOR_LINES.bee.map((l) => l.clipId)).toContain(kbLine!.clipId);
    await expect(page.locator('.world-bubble[data-bubble-tag="pollinator"]')).toContainText(kbLine!.en);
  });

  test('town bees and butterflies play Maisie English on click with bilingual subtitle and no ground walk', async ({ page }) => {
    test.setTimeout(150_000);
    await openApp(page, `${SUB}?devClock=10:00`);
    await createCharacter(page, { nickname: '小镇观察员', pet: /小狗|狗|Dog/i, petName: '豆豆' });
    await dismissGuide(page);
    await closeCelebrations(page);

    await gotoScene(page, 'town');
    await expect(page.locator('[data-pollinator-layer="true"]')).toHaveCount(1);
    await expect(page.locator('[data-pollinator-layer="true"]')).toBeVisible();

    // 小镇 42+ 处花坛/花箱分布在 6600×5000 地图上：用真实拖拽平移镜头到对应昆虫所在花丛再点击（不传送、不走动人物）
    for (const species of ['butterfly', 'bee'] as const) {
      const insect = await ensureClickableSpecies(page, species);
      expect(insect.species).toBe(species);
      const before = await playerTranslate(page);
      const assetId = await lastClipAfter(page, async () => {
        await page.mouse.click(insect.x, insect.y);
      });
      const line = lineForAsset(assetId);
      expect(line, `town click on ${species} plays Maisie clip, got ${assetId}`).toBeTruthy();
      expect(POLLINATOR_LINES[species].map((l) => l.clipId)).toContain(line!.clipId);

      const subtitle = page.locator('.scene-subtitle-pill');
      await expect(subtitle).toBeVisible();
      await expect(subtitle).toContainText(line!.en);
      await expectStationaryPlayer(page, before);
    }
  });
});
