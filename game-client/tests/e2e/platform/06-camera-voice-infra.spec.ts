import {
  content,
  createCharacter,
  dismissGuide,
  expect,
  expectClip,
  expectInvariant,
  gotoScene,
  lastClipAfter,
  openApp,
  test,
  waitForSceneCameraSettled,
} from '../helpers';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';

test.describe('T01 & T02：测试基础设施镜头稳定与语音竞态真实浏览器验证', () => {
  test('T01：waitForSceneCameraSettled 六类边界（正常停稳 / 持续运动 / 节点缺失 / 节点重建 / 属性无效 / 多窗慢停）', async ({ page }) => {
    await page.setContent(`
      <!doctype html>
      <html>
        <body>
          <svg class="cam-svg" viewBox="0 0 1180 820" width="1180" height="820"></svg>
          <div class="cam-world" style="transform: translate3d(0px, 0px, 0) scale(1)"></div>
        </body>
      </html>
    `);

    // 1a. 正常 viewBox 先变化 4 帧后停稳 → PASS
    await page.evaluate(() => {
      const svg = document.querySelector('svg.cam-svg')!;
      let f = 0;
      const step = () => {
        f += 1;
        if (f <= 4) {
          svg.setAttribute('viewBox', `${f * 20} 0 1180 820`);
          requestAnimationFrame(step);
        }
      };
      requestAnimationFrame(step);
    });
    await waitForSceneCameraSettled(page, 'svg.cam-svg', 'viewBox', { timeoutMs: 3_000, windowFrames: 30 });
    expect(await page.locator('svg.cam-svg').getAttribute('viewBox')).toBe('80 0 1180 820');

    // 1b. 正常 transform 先变化后停稳 → PASS
    await page.evaluate(() => {
      const world = document.querySelector('.cam-world') as HTMLElement;
      let f = 0;
      const step = () => {
        f += 1;
        if (f <= 3) {
          world.style.transform = `translate3d(${-f * 30}px, 0px, 0) scale(1)`;
          requestAnimationFrame(step);
        }
      };
      requestAnimationFrame(step);
    });
    await waitForSceneCameraSettled(page, '.cam-world', 'transform', { timeoutMs: 3_000, windowFrames: 30 });

    // 2. 镜头持续运动：绝不能在超窗后假阳性返回成功
    await page.evaluate(() => {
      const svg = document.querySelector('svg.cam-svg')!;
      let f = 0;
      const w = window as unknown as { __stopCamLoop?: () => void };
      let active = true;
      w.__stopCamLoop = () => { active = false; };
      const loop = () => {
        if (!active) return;
        f += 1;
        svg.setAttribute('viewBox', `${f * 10} 0 1180 820`);
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    });
    await expect(
      waitForSceneCameraSettled(page, 'svg.cam-svg', 'viewBox', { timeoutMs: 600, windowFrames: 8 }),
    ).rejects.toThrow();
    await page.evaluate(() => { (window as unknown as { __stopCamLoop?: () => void }).__stopCamLoop?.(); });

    // 3. 节点始终不存在 → 明确超时失败
    await expect(
      waitForSceneCameraSettled(page, 'svg.never-exists', 'viewBox', { timeoutMs: 450, windowFrames: 6 }),
    ).rejects.toThrow();

    // 4. 节点重建重置计数：A 保持 2 帧后被同 viewBox 的 B 替换，若 B 只停 1 帧又移动则必须失败；B 真正连续 3 帧稳定后才通过
    await page.evaluate(() => {
      let frame = 0;
      let active = true;
      const w = window as unknown as { __stopSwapLoop?: () => void };
      w.__stopSwapLoop = () => { active = false; };
      const swapLoop = () => {
        if (!active) return;
        frame += 1;
        if (frame % 3 === 0) {
          const old = document.querySelector('svg.cam-svg');
          const next = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
          next.setAttribute('class', 'cam-svg');
          next.setAttribute('viewBox', '0 0 1180 820');
          old?.replaceWith(next);
        }
        requestAnimationFrame(swapLoop);
      };
      requestAnimationFrame(swapLoop);
    });
    await expect(
      waitForSceneCameraSettled(page, 'svg.cam-svg', 'viewBox', { timeoutMs: 600, windowFrames: 10 }),
    ).rejects.toThrow();
    await page.evaluate(() => { (window as unknown as { __stopSwapLoop?: () => void }).__stopSwapLoop?.(); });
    await waitForSceneCameraSettled(page, 'svg.cam-svg', 'viewBox', { timeoutMs: 2_000, windowFrames: 20 });

    // 5. 属性无效：viewBox="0 0 0 820" 与 transform="none" 均不能判定稳定
    await page.evaluate(() => {
      document.querySelector('svg.cam-svg')!.setAttribute('viewBox', '0 0 0 820');
      (document.querySelector('.cam-world') as HTMLElement).style.transform = 'none';
    });
    await expect(
      waitForSceneCameraSettled(page, 'svg.cam-svg', 'viewBox', { timeoutMs: 450, windowFrames: 6 }),
    ).rejects.toThrow();
    await expect(
      waitForSceneCameraSettled(page, '.cam-world', 'transform', { timeoutMs: 450, windowFrames: 6 }),
    ).rejects.toThrow();

    // 6. 慢停跨内部观察窗（windowFrames=6，镜头持续移动 12 帧后停稳）→ 跨窗继续重试并在 timeout 内成功
    await page.evaluate(() => {
      const svg = document.querySelector('svg.cam-svg')!;
      svg.setAttribute('viewBox', '0 0 1180 820');
      let f = 0;
      const slow = () => {
        f += 1;
        if (f <= 12) {
          svg.setAttribute('viewBox', `${f * 8} 0 1180 820`);
          requestAnimationFrame(slow);
        }
      };
      requestAnimationFrame(slow);
    });
    await waitForSceneCameraSettled(page, 'svg.cam-svg', 'viewBox', { timeoutMs: 3_500, windowFrames: 6 });
    expect(await page.locator('svg.cam-svg').getAttribute('viewBox')).toBe('96 0 1180 820');
  });

  test('T02：lastClipAfter / expectClip 七类竞态与交互行为真实验证', async ({ page }) => {
    const voiceId = content.defaultVoice();
    await openApp(page);
    await page.getByRole('button', { name: /开始创建我的角色|新建角色/ }).first().click();
    await expect(page.locator('[data-opt-id="boy"]')).toBeVisible();

    // 1. 单次点击
    await expectClip(page, 'Boy.', () => page.locator('[data-opt-id="boy"]').click());

    // 2. 键盘激活（Enter 触发；keyup 绝不误清 keydown 触发的片段）
    await page.locator('[data-opt-id="girl"]').focus();
    await expectClip(page, 'Girl.', () => page.keyboard.press('Enter'));

    // 3. 连续快速操作：先点 Boy 再立刻点 Girl，只拿到最新选中的 Girl
    const rapidClip = await lastClipAfter(page, async () => {
      await page.locator('[data-opt-id="boy"]').click();
      await page.locator('[data-opt-id="girl"]').click();
    });
    expect(rapidClip).toBe(`voice.${voiceId}.girl`);

    // 4 & 5. 上一段解码/play 尚未完成 + 新语音开始后旧事件迟到：延迟 boy.mp3 的 play() 解析，紧接播放 girl.mp3，确认迟到 resolve 不覆盖 girl
    await page.evaluate(() => {
      const w = window as unknown as {
        __t02OrigPlay?: typeof HTMLMediaElement.prototype.play;
        __t02ReleaseBoy?: () => void;
      };
      w.__t02OrigPlay = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function playPatched(this: HTMLMediaElement) {
        const src = this.currentSrc || this.src || '';
        const orig = w.__t02OrigPlay!.call(this);
        if (src.includes('boy')) {
          return new Promise<void>((resolve, reject) => {
            w.__t02ReleaseBoy = () => orig.then(resolve, reject);
          });
        }
        return orig;
      };
    });
    const afterLateRace = await lastClipAfter(page, async () => {
      await page.locator('[data-opt-id="boy"]').click();
      await page.locator('[data-opt-id="girl"]').click();
    });
    expect(afterLateRace).toBe(`voice.${voiceId}.girl`);
    await page.evaluate(() => {
      const w = window as unknown as { __t02ReleaseBoy?: () => void; __t02OrigPlay?: typeof HTMLMediaElement.prototype.play };
      w.__t02ReleaseBoy?.();
      if (w.__t02OrigPlay) HTMLMediaElement.prototype.play = w.__t02OrigPlay;
    });
    await expectInvariant(
      page,
      async () => {
        expect(await page.evaluate(() => document.documentElement.dataset.lastClip)).toBe(`voice.${voiceId}.girl`);
      },
      { durationMs: 120 },
    );

    // 6. 操作取消或路由导航：先触发一条挂起音频，随后立刻切走页面路由，返回空串且迟到 resolve 不回写
    await page.evaluate(() => {
      const w = window as unknown as {
        __t02OrigPlay2?: typeof HTMLMediaElement.prototype.play;
        __t02ReleaseNavBoy?: () => void;
      };
      w.__t02OrigPlay2 = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function playCancelPatched(this: HTMLMediaElement) {
        const orig = w.__t02OrigPlay2!.call(this);
        if ((this.currentSrc || this.src || '').includes('boy')) {
          return new Promise<void>((resolve, reject) => {
            w.__t02ReleaseNavBoy = () => orig.then(resolve, reject);
          });
        }
        return orig;
      };
    });
    const cancelledClip = await lastClipAfter(
      page,
      async () => {
        await page.locator('[data-opt-id="boy"]').click();
        await page.evaluate(() => { window.location.hash = '#/profiles'; });
      },
      700,
    );
    expect(cancelledClip).toBe('');
    await page.evaluate(() => {
      const w = window as unknown as { __t02ReleaseNavBoy?: () => void; __t02OrigPlay2?: typeof HTMLMediaElement.prototype.play };
      w.__t02ReleaseNavBoy?.();
      if (w.__t02OrigPlay2) HTMLMediaElement.prototype.play = w.__t02OrigPlay2;
      window.location.hash = '#/create';
    });
    await expectInvariant(
      page,
      async () => {
        expect(await page.evaluate(() => document.documentElement.dataset.lastClip ?? '')).toBe('');
      },
      { durationMs: 120 },
    );

    // 7. 真实多段拼接语音：新建角色进银行取号，银行叫号播 ['dyn-queue-turn-intro', ..., 'dyn-queue-turn-end']，lastClipAfter 必须等到末段
    await openApp(page);
    await createCharacter(page, { nickname: '音序测试' });
    await dismissGuide(page);
    await gotoScene(page, 'bank');
    await waitForSceneCameraSettled(page, '[data-bank-stage] .bank-world', 'transform');
    await page.locator('[data-bank-hotspot="ticket_kiosk"]').click({ force: true });
    await expect(page.locator('[data-object-menu="true"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 6_000) });
    const actionClip = await lastClipAfter(
      page,
      () => page.locator('[data-oam-action="ticket_deposit"]').click(),
      scaledTimeout('ACTOR_ARRIVED', 15_000),
    );
    expect(actionClip).toBe(`voice.${voiceId}.bk-take-number`);
    const splicedEnd = await lastClipAfter(
      page,
      async () => {
        await expect(page.locator('[data-scene-status-slot="true"]')).toContainText(/B\d{2}/, { timeout: scaledTimeout('ACTOR_ARRIVED', 10_000) });
      },
      scaledTimeout('ACTOR_ARRIVED', 15_000),
    );
    // 取号机发号即播多段动态拼句 ['dyn-number-intro', ...num, 'fr-wish-please-dot']，lastClipAfter 必须等到最后一段
    expect(splicedEnd).toBe(`voice.${voiceId}.fr-wish-please-dot`);
  });
});
