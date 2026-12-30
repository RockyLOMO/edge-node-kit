/**
 * 55 号创建页预览动作的真实步态验收（iPad Air 11 1180×820）。
 *
 * 钉的是「预览不是独立模拟」这件事本身：
 * - 站 / 走 / 跑必须驱动真实骨骼（.rig-thigh / .rig-shin / .rig-foot / .rig-arm path 逐帧变化）；
 * - 预览人物上不许再挂 CSS 动画（旧的 xw-preview-walk / xw-preview-run 关键帧已删除）；
 * - 回到站立必须把骨骼写回静止值（不是停在半步姿势）；
 * - 四向朝向只显示一层画面（和场景同一套 base.css 规则），切换朝向不重画人物。
 *
 * 截图留证：站立 / 走 / 跑各若干帧，供人工复核肢体连接、服饰随动和穿模。
 */
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { expect, openApp, test, waitAnimationFrames } from '../helpers';

test.describe('55 号创建页预览真实步态（1180×820）', () => {
  test('站 / 走 / 跑驱动真实骨骼、无 CSS 动画、回到站立恢复静止、四向只显示一层', async ({ page }, testInfo) => {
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

    /** 当前骨骼节点的 transform / path 快照（活动视角那一层会被步态改写） */
    const rigSample = (): Promise<string[]> =>
      svg.evaluate((el) =>
        Array.from(el.querySelectorAll('.rig-thigh, .rig-shin, .rig-foot, .rig-arm path')).map(
          (n) => n.getAttribute('transform') ?? n.getAttribute('d') ?? '',
        ),
      );
    const animationName = (): Promise<string> => svg.evaluate((el) => getComputedStyle(el).animationName);
    /** 至少有一个节点离开了静止值 */
    const movedFrom = (rest: string[], samples: string[][]): boolean =>
      rest.some((value, idx) => samples.some((sample) => sample[idx] !== value));

    // 站立：没有任何 CSS 动画，骨骼是渲染器写出的静止值
    expect(await animationName()).toBe('none');
    const restSample = await rigSample();
    await page.screenshot({ path: testInfo.outputPath('55-preview-stand.png'), animations: 'disabled' });

    // 走：骨骼逐帧变化（不是整体平移 / 旋转）
    await page.locator('[data-preview-motion="walk"]').click();
    const walkSamples: string[][] = [];
    for (let i = 0; i < 8; i += 1) {
      await waitAnimationFrames(page, 4, 70);
      walkSamples.push(await rigSample());
      if (i === 2 || i === 5) await page.screenshot({ path: testInfo.outputPath(`55-preview-walk-${i}.png`) });
    }
    expect(new Set(walkSamples.map((s) => s.join('|'))).size).toBeGreaterThan(2);
    expect(movedFrom(restSample, walkSamples)).toBe(true);
    expect(await animationName()).toBe('none');

    // 跑：同样的骨骼在动
    await page.locator('[data-preview-motion="run"]').click();
    const runSamples: string[][] = [];
    for (let i = 0; i < 8; i += 1) {
      await waitAnimationFrames(page, 4, 60);
      runSamples.push(await rigSample());
      if (i === 2 || i === 5) await page.screenshot({ path: testInfo.outputPath(`55-preview-run-${i}.png`) });
    }
    expect(new Set(runSamples.map((s) => s.join('|'))).size).toBeGreaterThan(2);
    expect(movedFrom(restSample, runSamples)).toBe(true);
    expect(await animationName()).toBe('none');

    // 回到站立：骨骼写回静止值，不是停在半步姿势
    await page.locator('[data-preview-motion="stand"]').click();
    await expect.poll(rigSample, { timeout: scaledTimeout('UI_READY', 5_000) }).toEqual(restSample);

    // 朝向：rotate 只切显示层，不重画人物
    const rotate = page.locator('.create-rotate-btn');
    for (const facing of ['right', 'up', 'left']) {
      await rotate.click();
      await expect(svg).toHaveAttribute('data-facing', facing);
      await expect(svg.locator('.dir-view:visible')).toHaveCount(1);
    }
    await page.screenshot({ path: testInfo.outputPath('55-preview-facing-left.png'), animations: 'disabled' });
  });
});
