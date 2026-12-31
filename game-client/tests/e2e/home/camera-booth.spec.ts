import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { chromium, type Page } from '@playwright/test';
import {
  closeCelebrations,
  createCharacter,
  dismissGuide,
  expect,
  expectInvariant,
  expectNoHorizontalScroll,
  expectTouchTargets,
  openApp,
  registerAccount,
  test,
  waitAnimationFrames,
} from '../helpers';
import { installFastVoicePack } from '../fast-voice-pack';
import { resolveChannel } from '../../../../tools/playwright/shared-config';
import { VIEWPORTS, useOptions } from '../../../../tools/playwright/viewports';

/**
 * 生成一段 6 种非绿高饱和色块平移循环的 I420 Y4M 视频（160×120@20fps，16 帧循环）。
 * 不用 Chrome 默认假摄像头（它的底色本身就是大面积亮绿），以便严格验证取景画面 greenRatio≈0 且非纯色死帧。
 */
function writeSyntheticY4m(): string {
  const W = 160, H = 120, FRAMES = 16;
  const paletteRgb = [
    [230, 40, 50],   // 红
    [40, 70, 235],   // 蓝
    [240, 200, 30],  // 黄
    [170, 50, 220],  // 紫
    [255, 120, 200], // 粉
    [50, 180, 200],  // 青蓝（r=50，绝不命中纯绿 r<35）
  ];
  const toYuv = ([r, g, b]: number[]) => [
    Math.max(0, Math.min(255, Math.round(16 + (65.738 * r + 129.057 * g + 25.064 * b) / 256))),
    Math.max(0, Math.min(255, Math.round(128 + (-37.797 * r - 74.203 * g + 112.0 * b) / 256))),
    Math.max(0, Math.min(255, Math.round(128 + (112.0 * r - 93.786 * g - 18.214 * b) / 256))),
  ];
  const paletteYuv = paletteRgb.map(toYuv);
  const frameBytes = W * H + (W * H) / 2;
  const header = Buffer.from('YUV4MPEG2 W160 H120 F20:1 Ip A1:1 C420\n', 'ascii');
  const frameTag = Buffer.from('FRAME\n', 'ascii');
  const total = Buffer.alloc(header.length + FRAMES * (frameTag.length + frameBytes));
  header.copy(total, 0);
  let off = header.length;
  for (let f = 0; f < FRAMES; f++) {
    frameTag.copy(total, off);
    off += frameTag.length;
    const idxAt = (x: number, y: number) => {
      const bx = Math.floor((x + f * 3) / 20);
      const by = Math.floor((y + f * 2) / 20);
      return (((bx + by * 3) % 6) + 6) % 6;
    };
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) total[off + y * W + x] = paletteYuv[idxAt(x, y)][0];
    }
    off += W * H;
    for (let plane = 1; plane <= 2; plane++) {
      for (let cy = 0; cy < H / 2; cy++) {
        for (let cx = 0; cx < W / 2; cx++) {
          total[off + cy * (W / 2) + cx] = paletteYuv[idxAt(cx * 2, cy * 2)][plane];
        }
      }
      off += (W * H) / 4;
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'xw-cam-y4m-'));
  const file = join(dir, 'pattern.y4m');
  writeFileSync(file, total);
  return file.replace(/\\/g, '/');
}

const SYNTHETIC_Y4M = writeSyntheticY4m();

test.afterAll(() => {
  try { rmSync(dirname(SYNTHETIC_Y4M), { recursive: true, force: true }); } catch { /* ignore */ }
});

/**
 * Playwright 不允许在 describe 里 test.use({ launchOptions })（会强制新 worker）：
 * 需要自定义摄像头媒体启动参数的用例在这里手动 launch 独立浏览器与 iPad 横屏 context，
 * 并和默认 fixture 一样装快速语音包、用完严格关闭。
 */
async function withCameraPage<T>(baseURL: string | undefined, args: string[], run: (page: Page) => Promise<T>): Promise<T> {
  const resolvedBase = baseURL || process.env.E2E_EXTERNAL_BASE_URL || undefined;
  const browser = await chromium.launch({
    channel: resolveChannel(),
    headless: true,
    args,
  });
  let context = null;
  try {
    context = await browser.newContext({
      ...useOptions(VIEWPORTS.ipadLandscape),
      ...(resolvedBase ? { baseURL: resolvedBase } : {}),
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      permissions: ['camera'],
    });
    await installFastVoicePack(context);
    const page = await context.newPage();
    return await run(page);
  } finally {
    await context?.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
  }
}

async function enterCameraApp(page: Page): Promise<void> {
  await openApp(page);
  await registerAccount(page);
  await createCharacter(page, { nickname: '小摄影师', pet: /小猫|cat/i });
  await dismissGuide(page);
  await closeCelebrations(page);
  await page.locator('[data-open-phone="true"]').click();
  await expect(page.locator('[data-star-phone-modal="true"]')).toBeVisible();
  await page.locator('[data-sp-app="camera"]').click();
  await expect(page.locator('[data-sp-screen="camera"]')).toBeVisible();
}

/**
 * 采样相机画布中心取景区域的色彩指标（避开相框白边、角落隐私角标与底部标题）：
 * - greenRatio：YUV 全零纯绿像素占比（r<35, g>90, b<35）；
 * - buckets：量化颜色桶数（纯色死帧≈1，真实动态画面/角色画面远大于 6）；
 * - signature：抽样像素字符串，用于判断画面是否随实时视频变化或按快门后静止。
 */
async function samplePreview(page: Page) {
  return page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('.sp-cam-canvas');
    if (!canvas) return { found: false, greenRatio: 1, buckets: 0, signature: '', mean: [0, 0, 0] as number[] };
    const w = canvas.width;
    const h = canvas.height;
    const ctx = canvas.getContext('2d');
    if (!ctx || w < 10 || h < 10) return { found: false, greenRatio: 1, buckets: 0, signature: '', mean: [0, 0, 0] as number[] };
    const sx = Math.floor(w * 0.2);
    const sy = Math.floor(h * 0.2);
    const sw = Math.floor(w * 0.6);
    const sh = Math.floor(h * 0.5);
    const data = ctx.getImageData(sx, sy, sw, sh).data;
    let green = 0;
    let rSum = 0, gSum = 0, bSum = 0;
    const n = Math.max(1, data.length / 4);
    const bucketsSet = new Set<string>();
    const sigParts: number[] = [];
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i], g = data[i + 1], b = data[i + 2];
      rSum += r; gSum += g; bSum += b;
      if (r < 35 && g > 90 && b < 35) green += 1;
      if (i % 64 === 0) {
        bucketsSet.add(`${r >> 4},${g >> 4},${b >> 4}`);
        sigParts.push(r >> 3, g >> 3, b >> 3);
      }
    }
    return {
      found: true,
      greenRatio: green / n,
      buckets: bucketsSet.size,
      signature: sigParts.join(','),
      mean: [rSum / n, gSum / n, bSum / n],
    };
  });
}

test.describe('相机自拍亭：取景主体排版与菜单收纳（iPad Air 11）', () => {
  test('取景舞台宽度铺满、高度占主体且为最大区块，菜单紧凑不溢出面板', async ({ page }) => {
    test.setTimeout(120_000);
    await enterCameraApp(page);
    await page.locator('[data-sp-cam-avatar="true"]').click();
    await expect(page.locator('[data-sp-screen="camera"]')).toHaveAttribute('data-sp-cam-mode', 'avatar');

    const layout = await page.evaluate(() => {
      const body = document.querySelector<HTMLElement>('.sp-cam-body')!;
      const stage = document.querySelector<HTMLElement>('.sp-cam-stage')!;
      const tabs = document.querySelector<HTMLElement>('.sp-cam-tabs')!;
      const strip = document.querySelector<HTMLElement>('.sp-cam-strip')!;
      const shutter = document.querySelector<HTMLElement>('[data-sp-cam-shutter="true"]')!;
      const caption = document.querySelector<HTMLElement>('.sp-cam-caption')!;
      const r = (el: HTMLElement) => {
        const b = el.getBoundingClientRect();
        return { x: b.x, y: b.y, w: b.width, h: b.height, bottom: b.bottom, right: b.right };
      };
      return {
        body: r(body),
        stage: r(stage),
        tabs: r(tabs),
        strip: r(strip),
        shutter: r(shutter),
        caption: r(caption),
        bodyScrollH: body.scrollHeight,
        bodyClientH: body.clientHeight,
      };
    });

    // 舞台横向几乎铺满手机面板（旧版 max-width:210px 只占约一半宽）
    expect(layout.stage.w).toBeGreaterThanOrEqual(layout.body.w * 0.9);
    // 舞台高度占面板 50% 以上（旧版不到三成，菜单占大头）
    expect(layout.stage.h).toBeGreaterThanOrEqual(layout.body.h * 0.5);
    const stageArea = layout.stage.w * layout.stage.h;
    expect(stageArea).toBeGreaterThan(layout.tabs.w * layout.tabs.h * 6);
    expect(stageArea).toBeGreaterThan(layout.strip.w * layout.strip.h * 5);
    // 不需要滚动就能看到快门与标题输入框
    expect(layout.bodyScrollH).toBeLessThanOrEqual(layout.bodyClientH + 2);
    expect(layout.shutter.bottom).toBeLessThanOrEqual(layout.body.bottom + 1);
    expect(layout.caption.bottom).toBeLessThanOrEqual(layout.body.bottom + 1);

    await page.locator('[data-sp-cam-tab="frame"]').click();
    await page.locator('[data-sp-cam-frame="heart"]').click();
    await page.locator('[data-sp-cam-tab="bg"]').click();
    await page.locator('[data-sp-cam-bg]').first().click();
    await page.locator('[data-sp-cam-tab="sticker"]').click();
    await page.locator('[data-sp-cam-emoji="emoji:crown"]').click();

    await expectNoHorizontalScroll(page);
    await expectTouchTargets(page, 34, '相机自拍亭');
  });
});

test.describe('相机自拍亭：仿真动态摄像头链路（非纯绿、冻结与回退）', () => {
  test('摄像头画面满幅非绿且实时刷新，不强求方形 crop-and-scale，快门冻结、重拍恢复并存相册非绿', async ({ baseURL }) => {
    test.setTimeout(180_000);
    await withCameraPage(baseURL, [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-video-capture=${SYNTHETIC_Y4M}`,
    ], async (page) => {
      await enterCameraApp(page);
      const root = page.locator('[data-sp-screen="camera"]');
      await expect(root).toHaveAttribute('data-sp-cam-mode', 'camera', { timeout: 20_000 });
      await expect(root).toHaveAttribute('data-sp-cam-video-health', 'ok', { timeout: 10_000 });
      await expect(page.locator('.sp-cam-video')).toHaveCount(1);

      const videoInfo = await page.evaluate(() => {
        const v = document.querySelector<HTMLVideoElement>('.sp-cam-video')!;
        const track = (v.srcObject as MediaStream | null)?.getVideoTracks?.()[0];
        return {
          vw: v.videoWidth,
          vh: v.videoHeight,
          trackState: track?.readyState,
          settings: track?.getSettings?.() ?? {},
        };
      });
      expect(videoInfo.vw).toBeGreaterThanOrEqual(64);
      expect(videoInfo.trackState).toBe('live');
      expect(Math.abs(Number(videoInfo.settings.width) / Number(videoInfo.settings.height) - 1)).toBeGreaterThan(0.05);

      const s1 = await samplePreview(page);
      expect(s1.found).toBe(true);
      expect(s1.greenRatio).toBeLessThan(0.01);
      expect(s1.buckets).toBeGreaterThanOrEqual(6);
      await expect.poll(async () => (await samplePreview(page)).signature, { timeout: 5_000 }).not.toBe(s1.signature);

      await page.locator('[data-sp-cam-shutter="true"]').click();
      await expect(page.locator('[data-sp-cam-save="true"]')).toBeVisible();
      await waitAnimationFrames(page, 4, 150);
      const f1 = await samplePreview(page);
      await expectInvariant(
        page,
        async () => {
          const cur = await samplePreview(page);
          expect(cur.signature).toBe(f1.signature);
        },
        { durationMs: 650 },
      );
      const f2 = await samplePreview(page);
      expect(f1.greenRatio).toBeLessThan(0.01);

      await page.getByRole('button', { name: /Retake|重拍/i }).click();
      await expect(page.locator('[data-sp-cam-shutter="true"]')).toBeVisible();
      await expect.poll(async () => (await samplePreview(page)).signature, { timeout: 5_000 }).not.toBe(f2.signature);

      await page.locator('[data-sp-cam-shutter="true"]').click();
      await page.locator('[data-sp-cam-save="true"]').click();
      const openAlbum = page.locator('[data-sp-cam-album="true"]');
      await expect(openAlbum).toBeVisible({ timeout: 40_000 });
      await openAlbum.click();
      await expect(page.locator('[data-sp-screen="photos"]')).toBeVisible({ timeout: 15_000 });
      const cellImg = page.locator('.sp-photo-cell img').first();
      await expect(cellImg).toBeVisible({ timeout: 15_000 });
      const albumStats = await cellImg.evaluate(async (img: HTMLImageElement) => {
        await img.decode().catch(() => undefined);
        const c = document.createElement('canvas');
        c.width = 80;
        c.height = 80;
        const ctx = c.getContext('2d')!;
        ctx.drawImage(img, 0, 0, 80, 80);
        const d = ctx.getImageData(10, 10, 60, 40).data;
        let green = 0;
        const buckets = new Set<string>();
        const n = d.length / 4;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i] < 35 && d[i + 1] > 90 && d[i + 2] < 35) green++;
          if (i % 16 === 0) buckets.add(`${d[i] >> 4},${d[i + 1] >> 4},${d[i + 2] >> 4}`);
        }
        return { greenRatio: green / n, buckets: buckets.size, naturalWidth: img.naturalWidth };
      });
      expect(albumStats.naturalWidth).toBeGreaterThan(100);
      expect(albumStats.greenRatio).toBeLessThan(0.01);
      expect(albumStats.buckets).toBeGreaterThanOrEqual(5);
    });
  });

  test('摄像头轨道异常结束（ended）时自动回退角色头像，不留在死流/绿屏上', async ({ baseURL }) => {
    test.setTimeout(120_000);
    await withCameraPage(baseURL, [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-video-capture=${SYNTHETIC_Y4M}`,
    ], async (page) => {
      await enterCameraApp(page);
      const root = page.locator('[data-sp-screen="camera"]');
      await expect(root).toHaveAttribute('data-sp-cam-mode', 'camera', { timeout: 20_000 });
      await expect(root).toHaveAttribute('data-sp-cam-video-health', 'ok', { timeout: 10_000 });

      await page.evaluate(() => {
        const v = document.querySelector<HTMLVideoElement>('.sp-cam-video')!;
        const track = (v.srcObject as MediaStream | null)?.getVideoTracks?.()[0];
        track?.stop();
        track?.dispatchEvent(new Event('ended'));
      });

      await expect(root).toHaveAttribute('data-sp-cam-mode', 'avatar', { timeout: 10_000 });
      await expect(page.locator('.sp-cam-status')).toBeVisible();
      const s = await samplePreview(page);
      expect(s.greenRatio).toBeLessThan(0.01);
    });
  });
});

test.describe('相机自拍亭：物理机真实摄像头', () => {
  test('真实摄像头出流则画面非绿且有真实纹理；硬件无信号则回退头像，全程取景框不出现纯绿死块', async ({ baseURL }) => {
    test.setTimeout(150_000);
    // 只自动允许权限，绝不传 --use-fake-device-for-media-stream：直接读物理机真实摄像头
    await withCameraPage(baseURL, ['--use-fake-ui-for-media-stream'], async (page) => {
      await enterCameraApp(page);
      const root = page.locator('[data-sp-screen="camera"]');

      let sawRealCamera = false;
      const deadline = Date.now() + 25_000;
      while (Date.now() < deadline) {
        const mode = await root.getAttribute('data-sp-cam-mode');
        const health = await root.getAttribute('data-sp-cam-video-health');
        const s = await samplePreview(page);
        expect(s.found).toBe(true);
        expect(s.greenRatio, `mode=${mode} health=${health} 取景区域不应为纯绿画面`).toBeLessThan(0.05);
        if (mode === 'camera' && health === 'ok') {
          const info = await page.evaluate(() => {
            const v = document.querySelector<HTMLVideoElement>('.sp-cam-video')!;
            const track = (v.srcObject as MediaStream | null)?.getVideoTracks?.()[0];
            return { vw: v.videoWidth, readyState: v.readyState, trackState: track?.readyState };
          });
          if (info.vw >= 64 && info.readyState >= 2 && info.trackState === 'live' && s.buckets > 6) {
            sawRealCamera = true;
            break;
          }
        }
        if (mode === 'avatar') {
          await expectInvariant(
            page,
            async () => {
              const after = await samplePreview(page);
              expect(after.greenRatio).toBeLessThan(0.05);
            },
            { durationMs: 1500 },
          );
          break;
        }
        await waitAnimationFrames(page, 6, 500);
      }

      if (sawRealCamera) {
        await page.locator('[data-sp-cam-shutter="true"]').click();
        await page.locator('[data-sp-cam-save="true"]').click();
        await expect(page.locator('[data-sp-cam-album="true"]')).toBeVisible({ timeout: 40_000 });
        const s = await samplePreview(page);
        expect(s.greenRatio).toBeLessThan(0.05);
        expect(s.buckets).toBeGreaterThan(6);
      }
    });
  });
});
