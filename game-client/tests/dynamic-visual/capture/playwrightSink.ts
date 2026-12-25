/**
 * 60 号 §4 的 Playwright 画面通道：在 capture/frames.ts 的 NodeFileCaptureSink 之上，把「真实截图」这一步接进来。
 *
 * 一帧 = 一次 page.screenshot（整视口，PNG，设备像素 = CSS px × dpr）。尺寸按 planFrameShot 算好的应有尺寸核对（assertPngSize），
 * 不符直接拒绝，不把错尺寸的图交给 sink。局部无损放大按 recording.ts 的规则：固定相位帧可以对静止的同一提交再截一张
 * 裁剪框（设备像素）再最近邻整数倍放大；连续帧只能从整帧那一张图上裁（页面在动，再截一张就是另一帧）。
 * 截完再读一次采集桥的 renderSeq：和取关节那一次不是同一次渲染提交，这一帧的图和几何就对不上，直接报错而不是存下来。
 *
 * 录像不走这里：实验室页面的录像是采集桥 record() 的真实 MediaRecorder 产物（Node 侧在 e2e/domains/dynamicVisual.ts 里换成
 * ClipData 交给 beginClip / endClip）。
 */
import type { Page } from '@playwright/test';
import { NodeFileCaptureSink, CaptureSinkError, type CaptureSinkOptions } from './frames.js';
import {
  FrameShotLedger,
  assertPngSize,
  planFrameShot,
  type DetailSpec,
  type FrameShotPlan,
  type PlannedDetail,
} from './recording.js';
import { cropImage, decodePng, encodePng, toRGBA, upscaleNearest } from '../report/png.js';
import type { ClipRect, FrameCaptureRequest } from '../core/types.js';

export interface FrameShotRequest {
  readonly frame: number;
  readonly continuous: boolean;
  readonly detail?: DetailSpec;
  /** 固定相位帧重新 seek 同一相位后允许替换之前的那张图（账本只认最后一次） */
  readonly reshoot?: boolean;
}

export interface FrameShot {
  readonly plan: FrameShotPlan;
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly detail: { readonly png: Uint8Array; readonly rect: ClipRect; readonly scale: number; readonly label: string; readonly source: PlannedDetail['source'] } | null;
}

export interface PlaywrightCaptureSinkOptions extends CaptureSinkOptions {
  /** 视口的 CSS px 尺寸；不传就从 page.viewportSize() 读 */
  readonly viewport?: { readonly width: number; readonly height: number };
}

export class PlaywrightCaptureSink extends NodeFileCaptureSink {
  private readonly page: Page;
  private readonly viewport: { readonly width: number; readonly height: number };
  private readonly ledger = new FrameShotLedger();

  constructor(page: Page, caseDir: string, opts: PlaywrightCaptureSinkOptions) {
    super(caseDir, opts);
    if (!opts.viewport) throw new CaptureSinkError('invalid-id', 'PlaywrightCaptureSink needs the viewport size in CSS px');
    this.page = page;
    this.viewport = { width: opts.viewport.width, height: opts.viewport.height };
  }

  /** 打开一条画面通道：dpr 取页面真实的 devicePixelRatio（和声明的不一致直接报错），视口取 Playwright 的视口 */
  static async open(page: Page, caseDir: string, opts: { dpr?: number; viewport?: PlaywrightCaptureSinkOptions['viewport'] } = {}): Promise<PlaywrightCaptureSink> {
    const size = opts.viewport ?? page.viewportSize();
    if (!size) throw new CaptureSinkError('invalid-id', 'PlaywrightCaptureSink: the page has no viewport');
    const actual = await page.evaluate(() => window.devicePixelRatio);
    if (typeof actual !== 'number' || !Number.isFinite(actual) || actual <= 0) {
      throw new CaptureSinkError('invalid-id', `PlaywrightCaptureSink: devicePixelRatio is ${String(actual)}`);
    }
    if (opts.dpr !== undefined && Math.abs(opts.dpr - actual) > 1e-9) {
      throw new CaptureSinkError('size-mismatch', `device pixel ratio is ${actual}, but the case declares ${opts.dpr}: screenshots would not be ${opts.dpr}× the CSS px`);
    }
    return new PlaywrightCaptureSink(page, caseDir, { dpr: actual, viewport: size });
  }

  get cssViewport(): { readonly width: number; readonly height: number } {
    return this.viewport;
  }

  /** 一帧的截图计划（纯函数；不截图） */
  plan(req: Omit<FrameShotRequest, 'reshoot'>): FrameShotPlan {
    return planFrameShot({ frame: req.frame, continuous: req.continuous, dpr: this.dpr, viewport: this.viewport, ...(req.detail ? { detail: req.detail } : {}) });
  }

  /** 截一帧：整视口一张 + 可选的局部放大；尺寸逐张核对；连续帧只截一次 */
  async shootFrame(req: FrameShotRequest): Promise<FrameShot> {
    const plan = this.plan(req);
    this.ledger.claim(req.frame, req.continuous, { reshoot: req.reshoot });
    const what = `Frame ${req.frame}`;
    const png = await this.page.screenshot({ type: 'png', animations: 'allow', caret: 'hide' });
    assertPngSize(png, plan.expectedWidth, plan.expectedHeight, `${what} viewport screenshot`);
    let detail: FrameShot['detail'] = null;
    if (plan.detail) {
      const d = plan.detail;
      const bytes = d.source === 'second-screenshot' ? await this.shotDetail(d, what) : this.croppedDetail(d, png);
      assertPngSize(bytes, d.expectedWidth, d.expectedHeight, `${what} detail "${d.label}" x${d.scale}`);
      detail = { png: bytes, rect: d.rect, scale: d.scale, label: d.label, source: d.source };
    }
    return { plan, png, width: plan.width, height: plan.height, detail };
  }

  /** 固定相位帧：对静止的同一提交再截一张裁剪框（设备像素），最近邻整数倍放大 */
  private async shotDetail(d: PlannedDetail, what: string): Promise<Uint8Array> {
    const bytes = await this.page.screenshot({
      type: 'png',
      clip: { x: d.rect.x, y: d.rect.y, width: d.rect.width, height: d.rect.height },
      scale: 'device',
      animations: 'allow',
      caret: 'hide',
    });
    assertPngSize(bytes, d.shotWidth, d.shotHeight, `${what} detail "${d.label}" clipped screenshot`);
    return encodePng(upscaleNearest(decodePng(bytes), d.scale));
  }

  /** 连续帧（或要求同源时）：从整帧那一张图上裁出设备像素，最近邻整数倍放大；原图字节不动 */
  private croppedDetail(d: PlannedDetail, full: Uint8Array): Uint8Array {
    const x = Math.round(d.rect.x * this.dpr);
    const y = Math.round(d.rect.y * this.dpr);
    const cropped = cropImage(toRGBA(decodePng(full)), x, y, d.shotWidth, d.shotHeight);
    return encodePng(upscaleNearest(cropped, d.scale));
  }

  /** 把一次截图组装成 saveFrame 的请求：整帧永远在，局部放大是附加产物；视口（CSS px）随产物记录 */
  frameRequest(shot: FrameShot, meta: { readonly frame: number; readonly tMs: number; readonly phase?: number; readonly cycle?: number; readonly renderSeq?: number }): FrameCaptureRequest {
    const req: FrameCaptureRequest = {
      frame: meta.frame,
      tMs: meta.tMs,
      ...(meta.phase !== undefined ? { phase: meta.phase } : {}),
      ...(meta.cycle !== undefined ? { cycle: meta.cycle } : {}),
      ...(meta.renderSeq !== undefined ? { renderSeq: meta.renderSeq } : {}),
      png: shot.png,
      width: shot.width,
      height: shot.height,
      viewport: { x: 0, y: 0, width: shot.width, height: shot.height, space: 'css-px' },
    };
    if (shot.detail) {
      req.detail = { rect: shot.detail.rect, png: shot.detail.png, scale: shot.detail.scale, label: shot.detail.label };
    }
    return req;
  }
}
