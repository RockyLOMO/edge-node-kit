/**
 * 55 号创建页预览动作的真实步态验收（iPad Air 11 1180×820；76 号阶段 3 更新为 Pixi 单轨断言）。
 *
 * 钉的是「预览不是独立 CSS 模拟、走跑由真实 2.5D 骨骼驱动上屏」这件事本身：
 * - 预览人物由 Pixi 渲染到预览本地画布（data-preview-pixi-canvas），有真实非透明像素；
 * - 站 / 走 / 跑过程中画面像素签名随步态逐帧变化（不是静止贴图或整体 CSS 平移）；
 * - 预览人物上不许挂 CSS 动画（旧的 xw-preview-walk / xw-preview-run 关键帧已删除）；
 * - 回到站立后画面恢复静止（连续两帧像素签名完全一致，不停在半步循环）；
 * - 四向朝向切换正确、静态外观 SVG 只显示一层朝向（保留外观 DOM 合同与命中）。
 *
 * 截图留证：站立 / 走 / 跑各若干帧，供人工复核肢体连接、服饰随动和穿模。
 */
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { expect, openApp, test } from '../helpers';

test.describe('55 号创建页预览真实步态（1180×820，Pixi 单轨）', () => {
  test('站 / 走 / 跑由 Pixi 真实骨骼驱动、无 CSS 动画、回到站立恢复静止、四向只显示一层', async ({ page }, testInfo) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 180_000));
    await openApp(page);
    await page.getByRole('button', { name: /开始创建我的角色|新建角色/ }).first().click();
    await expect(page.locator('.entry-shell[data-entry-page="create"]')).toBeVisible();
    // 第 0 步先明确选性别（55 号），预览随后按完整外观渲染
    await page.getByRole('radio', { name: /女孩/ }).click();

    const stage = page.locator('.create-preview-stage');
    const svg = stage.locator('svg.room-character');
    await expect(svg).toBeVisible();
    // 四向人物一次画好：正 / 背 / 侧三层都在 DOM 里（对称外观没有独立的朝左层），朝向层由 CSS 决定显示
    expect(await svg.locator('.dir-view').count()).toBeGreaterThanOrEqual(3);

    const pixiCanvas = stage.locator('[data-preview-pixi-canvas]');
    await expect(pixiCanvas).toBeVisible({ timeout: 20_000 });
    await expect(stage).toHaveAttribute('data-preview-engine', 'pixi');

    /** 预览 Pixi 画布的非透明像素签名（按 16px 步长抽样 RGBA，避免整图大字符串传输） */
    const frameSignature = (): Promise<string> =>
      pixiCanvas.evaluate((el) => {
        const c = el as HTMLCanvasElement;
        const ctx = c.getContext('2d');
        if (!ctx) return 'no-ctx';
        const img = ctx.getImageData(0, 0, c.width, c.height).data;
        let opaque = 0;
        let h = 2166136261;
        for (let y = 0; y < c.height; y += 4) {
          for (let x = 0; x < c.width; x += 4) {
            const i = (y * c.width + x) * 4;
            if (img[i + 3]! > 8) {
              opaque++;
              h ^= (img[i]! << 16) ^ (img[i + 1]! << 8) ^ img[i + 2]! ^ img[i + 3]!;
              h = Math.imul(h, 16777619) >>> 0;
            }
          }
        }
        return `${opaque}:${h}`;
      });
    const opaqueCount = async (): Promise<number> => Number((await frameSignature()).split(':')[0]);
    const animationName = (): Promise<string> => svg.evaluate((el) => getComputedStyle(el).animationName);

    // 站立：Pixi 画面非空、没有 CSS 动画
    expect(await opaqueCount()).toBeGreaterThan(500);
    expect(await animationName()).toBe('none');
    await page.screenshot({ path: testInfo.outputPath('55-preview-stand.png'), animations: 'disabled' });

    // 走：Pixi 骨骼逐帧变化
    await page.locator('[data-preview-motion="walk"]').click();
    await expect(stage).toHaveAttribute('data-motion', 'walk');
    const walkSamples: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      await page.waitForTimeout(70);
      walkSamples.push(await frameSignature());
      if (i === 2 || i === 5) await page.screenshot({ path: testInfo.outputPath(`55-preview-walk-${i}.png`) });
    }
    expect(new Set(walkSamples).size, 'walk 预览画面随步态变化').toBeGreaterThan(2);
    expect(await animationName()).toBe('none');

    // 跑：同样的 Pixi 骨骼在动
    await page.locator('[data-preview-motion="run"]').click();
    await expect(stage).toHaveAttribute('data-motion', 'run');
    const runSamples: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      await page.waitForTimeout(60);
      runSamples.push(await frameSignature());
      if (i === 2 || i === 5) await page.screenshot({ path: testInfo.outputPath(`55-preview-run-${i}.png`) });
    }
    expect(new Set(runSamples).size, 'run 预览画面随步态变化').toBeGreaterThan(2);
    expect(await animationName()).toBe('none');

    // 回到站立：画面恢复静止，不停在半步循环
    await page.locator('[data-preview-motion="stand"]').click();
    await page.waitForTimeout(400);
    const settledA = await frameSignature();
    await page.waitForTimeout(200);
    const settledB = await frameSignature();
    expect(settledB).toBe(settledA);

    // 朝向：rotate 切朝向，静态外观合同层同步朝向且只露一层
    const rotate = page.locator('.create-rotate-btn');
    for (const facing of ['right', 'up', 'left']) {
      await rotate.click();
      await expect(svg).toHaveAttribute('data-facing', facing);
      await expect(pixiCanvas).toHaveAttribute('data-slice-facing', facing, { timeout: 15_000 });
      await expect(svg.locator('.dir-view:visible')).toHaveCount(1);
      await expect.poll(async () => Number((await frameSignature()).split(':')[0])).toBeGreaterThan(500);
    }
    await page.screenshot({ path: testInfo.outputPath('55-preview-facing-left.png'), animations: 'disabled' });
  });
});
