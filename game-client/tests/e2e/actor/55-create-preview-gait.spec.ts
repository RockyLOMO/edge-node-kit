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
import { HOME_INDOOR_PROFILE } from '../../../src/core/scene/actor/indoorActorProfile';
import { resolvedHumanSpec } from '../../../src/core/scene/movement/actorMotion';
import { DEFAULT_HUMAN_RUN_SCALE } from '../../../src/core/scene/movement/biomechanics';
import { STRIDE_ANKLE_HEIGHT } from '../../../src/core/scene/movement/humanGait3d';
import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../../src/core/scene/navigation/spatialAnchors';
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

  test('四向预览的实际踝点按室内走跑周期回到原位', async ({ page }) => {
    await page.clock.install();
    await openApp(page);
    await page.getByRole('button', { name: /开始创建我的角色|新建角色/ }).first().click();
    await page.getByRole('radio', { name: /女孩/ }).click();
    const svg = page.locator('.create-preview-stage svg.room-character');
    const scale = HOME_INDOOR_PROFILE.human.scale;
    await expect(svg.locator('[data-actor-scale]')).toHaveAttribute('data-actor-scale', String(scale));
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    const ankles = () => svg.locator('.dir-view:visible .rig-shin').evaluateAll((nodes, height) =>
      nodes.map(node => {
        const shin = node as SVGGraphicsElement;
        const [x, y] = shin.dataset.sole!.split(',').map(Number);
        const parent = shin.parentNode as SVGGraphicsElement;
        const local = parent.getCTM()!.inverse().multiply(shin.getCTM()!);
        const p = new DOMPoint(x, y - height).matrixTransform(local);
        return { x: p.x, y: p.y };
      }), STRIDE_ANKLE_HEIGHT);
    for (const facing of ['down', 'right', 'up', 'left']) {
      if (facing !== 'down') await page.locator('.create-rotate-btn').click();
      await expect(svg).toHaveAttribute('data-facing', facing);
      for (const gait of ['walk', 'run'] as const) {
        await page.locator(`[data-preview-motion="${gait}"]`).click();
        await page.clock.runFor(320);
        const start = await ankles();
        expect(start).toHaveLength(2);
        const gain = gait === 'walk' ? 1 : DEFAULT_HUMAN_RUN_SCALE[facing === 'right' || facing === 'left' ? 'x' : 'y'];
        const speed = gait === 'run' ? ACTOR_JOG_SPEED * gain : ACTOR_WALK_SPEED;
        const period = 2000 * resolvedHumanSpec(gait, scale, gain).stride / speed;
        // 用最接近 16ms 整帧的两个跑步周期或一个步行周期，避免半帧舍入掩盖步频偏差。
        const ticks = Math.round(period * (gait === 'run' ? 2 : 1) / 16);
        const quarter = Math.round(period / 64);
        await page.clock.runFor(quarter * 16);
        const swing = await ankles();
        await page.clock.runFor(quarter * 16);
        const opposite = await ankles();
        await page.clock.runFor((ticks - 2 * quarter) * 16);
        const end = await ankles();
        const drift = (sample: typeof start) => Math.max(...sample.map((p, i) => Math.hypot(p.x - start[i].x, p.y - start[i].y)));
        // 正背视角两踝交错时纵向投影可能重合，同时采四分之一周期，避免把交错误判为静止。
        expect(Math.max(drift(swing), drift(opposite)), `${facing} ${gait} 交替迈步`).toBeGreaterThan(6);
        expect(drift(end), `${facing} ${gait} 整周期回位`).toBeLessThan(5);
      }
    }
  });
});
