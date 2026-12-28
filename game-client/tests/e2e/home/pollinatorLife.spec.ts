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
      const layers = Array.from(document.querySelectorAll('[data-pollinator-layer="true"]')).map((l) => ({
        parent: l.parentElement?.outerHTML.slice(0, 120),
        display: (l as SVGGElement).style.display,
        rect: l.getBoundingClientRect().toJSON(),
      }));
      const all = Array.from(document.querySelectorAll('[data-pollinator]')).map((el) => {
        const hit = el.querySelector('[data-pollinator-hit]');
        const r = hit?.getBoundingClientRect();
        const cx = r ? r.left + r.width / 2 : -1;
        const cy = r ? r.top + r.height / 2 : -1;
        const stack = cx >= 0 && cy >= 0 ? document.elementsFromPoint(cx, cy).slice(0, 4).map((n) => `${n.tagName}.${n.getAttribute('class') ?? ''}`) : [];
        return {
          id: el.getAttribute('data-pollinator'),
          sp: el.getAttribute('data-species'),
          state: el.getAttribute('data-state'),
          display: (el as SVGGElement).style.display,
          x: Math.round(cx),
          y: Math.round(cy),
          rw: r ? Math.round(r.width) : 0,
          stack,
        };
      });
      return { matchesSel: document.querySelectorAll(sel).length, innerW: window.innerWidth, innerH: window.innerHeight, layers, total: all.length, insects: all.slice(0, 12) };
    }, selector);
    throw new Error('findClickableInsect timeout diag=' + JSON.stringify(diag));
  }
  const found = await page.evaluate(probe, selector);
  expect(found, `expected clickable insect matching ${selector}`).not.toBeNull();
  return found!;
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

/** 把小镇镜头移到花园与公园分区（只移镜头不传送人物；四角邻接导航最多两跳） */
async function focusTownGardenPark(page: Page): Promise<void> {
  const world = '.town-2d-svg';
  const direct = page.locator('[data-zone-nav-target="garden_park"]:not(.is-occluded)');
  for (let hop = 0; hop < 3; hop += 1) {
    if (await direct.isVisible().catch(() => false)) {
      const prev = await page.locator(world).getAttribute('viewBox');
      await direct.tap();
      if (prev) await expect(page.locator(world)).not.toHaveAttribute('viewBox', prev, { timeout: 10_000 }).catch(() => undefined);
      await waitForSceneCameraSettled(page, world, 'viewBox');
      return;
    }
    const step = page
      .locator('[data-zone-nav-target="market_square"]:not(.is-occluded), [data-zone-nav-target="civic_plaza"]:not(.is-occluded), [data-zone-nav-target="home_lane"]:not(.is-occluded), [data-zone-nav-target="south_home"]:not(.is-occluded)')
      .first();
    await expect(step).toBeVisible({ timeout: 10_000 });
    await step.tap();
    await waitForSceneCameraSettled(page, world, 'viewBox');
  }
  throw new Error('未能切到小镇 garden_park 镜头');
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

    // 小镇有 42 处花坛/花箱分布在 6600×5000 地图上，先把镜头移到花园公园花坛聚集区（不动人物）
    await focusTownGardenPark(page);

    for (const species of ['butterfly', 'bee'] as const) {
      const insect = await findClickableInsect(page, species, 25_000);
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
