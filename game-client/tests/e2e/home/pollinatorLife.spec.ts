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
} from '../helpers';

/** 在舞台可见且未被遮挡的热区内找到一只指定种类的昆虫并返回热区中心 CSS 坐标 */
async function findClickableInsect(page: Page, species: PollinatorSpecies): Promise<{ x: number; y: number; id: string }> {
  const selector = `[data-pollinator-layer="true"] [data-pollinator][data-species="${species}"]`;
  await expect.poll(async () => {
    return page.evaluate((sel) => {
      for (const el of Array.from(document.querySelectorAll(sel))) {
        const hit = el.querySelector('[data-pollinator-hit]');
        const r = hit?.getBoundingClientRect();
        if (!r || r.width < 20) continue;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        if (cx < 24 || cy < 84 || cx > window.innerWidth - 24 || cy > window.innerHeight - 96) continue;
        const top = document.elementFromPoint(cx, cy);
        if (top && (top === hit || el.contains(top))) return true;
      }
      return false;
    }, selector).catch(() => false);
  }, { timeout: 20_000 }).toBe(true);

  return page.evaluate((sel) => {
    for (const el of Array.from(document.querySelectorAll(sel))) {
      const hit = el.querySelector('[data-pollinator-hit]');
      const r = hit?.getBoundingClientRect();
      if (!r || r.width < 20) continue;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (cx < 24 || cy < 84 || cx > window.innerWidth - 24 || cy > window.innerHeight - 96) continue;
      const top = document.elementFromPoint(cx, cy);
      if (top && (top === hit || el.contains(top))) return { x: cx, y: cy, id: el.getAttribute('data-pollinator') ?? '' };
    }
    throw new Error('No clickable ' + sel + ' inside safe viewport');
  }, selector);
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

    // 键盘 Enter 激活同一只/同类昆虫也播放对应录音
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

    const insect = await findClickableInsect(page, 'butterfly');
    const before = await playerTranslate(page);
    const assetId = await lastClipAfter(page, async () => {
      await page.mouse.click(insect.x, insect.y);
    });
    const line = lineForAsset(assetId);
    expect(line, `town click plays Maisie butterfly clip, got ${assetId}`).toBeTruthy();
    expect(POLLINATOR_LINES.butterfly.map((l) => l.clipId)).toContain(line!.clipId);

    const subtitle = page.locator('.scene-subtitle-pill');
    await expect(subtitle).toBeVisible();
    await expect(subtitle).toContainText(line!.en);
    await expectStationaryPlayer(page, before);
  });
});
