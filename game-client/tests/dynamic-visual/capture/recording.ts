/**
 * 60 号 §4 的真实采集在落盘之前的「计划与核对」（纯 Node：不碰浏览器、不碰文件，Playwright 实现 capture/playwrightSink.ts
 * 和单测共用这一份）。
 *
 * 固定相位帧：seek 之后页面是静止的，整帧截一次视口；局部无损放大（×2 / ×3）是同一渲染提交的派生物——
 *   - 'second-screenshot'：对静止的同一提交再截一张裁剪框（设备像素），再最近邻整数倍放大；连续帧不允许；
 *   - 'same-bytes'：从整帧那一张图上裁出来再放大；连续帧只能走这一条（页面在动，再截一张就是另一帧了）。
 * 连续帧永远只截一次：局部放大只能从同一张图上裁，FrameShotLedger 也拒绝同一帧号的第二次截图。
 *
 * 录像：实验室采集桥 record() 交回的是页面里的真实 MediaRecorder 录像（base64）+ 每帧时序。这里把它换成协议的 ClipData，
 * 帧时序如实保留：标称帧率 60 是目标，实测帧率、掉帧、重复帧都按真实到达时刻算，不删帧、不补帧。
 */
import { CaptureSinkError, hasVideoContainerMagic, readPngSize } from './frames.js';
import type { ClipData, ClipRect } from '../core/types.js';

export type DetailSource = 'same-bytes' | 'second-screenshot';

/** 局部无损放大：裁剪框（css-px 或 device-px）、倍率（2 / 3）、用途标签、来源 */
export interface DetailSpec {
  readonly rect: ClipRect;
  readonly scale: 2 | 3;
  readonly label?: string;
  readonly source?: DetailSource;
}

export interface FrameShotPlanInput {
  readonly frame: number;
  /** 连续采样帧（页面在动）：只能截一次，局部放大只能从同一张图裁 */
  readonly continuous: boolean;
  readonly dpr: number;
  /** 视口的 CSS px 尺寸 = 整帧截图尺寸 */
  readonly viewport: { readonly width: number; readonly height: number };
  readonly detail?: DetailSpec;
}

export interface PlannedDetail {
  /** 裁剪框（整数 css-px：Playwright 的裁剪截图按 CSS 像素取整，整数的框尺寸才可预测） */
  readonly rect: ClipRect;
  readonly scale: 2 | 3;
  readonly label: string;
  readonly source: DetailSource;
  /** 截出来的裁剪图应有的设备像素尺寸 */
  readonly shotWidth: number;
  readonly shotHeight: number;
  /** 产物（放大后）应有的设备像素尺寸 */
  readonly expectedWidth: number;
  readonly expectedHeight: number;
}

export interface FrameShotPlan {
  readonly frame: number;
  readonly continuous: boolean;
  readonly dpr: number;
  readonly width: number;
  readonly height: number;
  /** 整帧 PNG 应有的设备像素尺寸 */
  readonly expectedWidth: number;
  readonly expectedHeight: number;
  readonly detail: PlannedDetail | null;
}

function positiveFinite(n: unknown, what: string): number {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) {
    throw new CaptureSinkError('size-mismatch', `${what} must be a positive finite number, got ${String(n)}`);
  }
  return n;
}

/**
 * 把一个 CSS px 矩形对齐到整数 CSS 像素。实测（Playwright 1.65，Chrome）：裁剪截图先按 CSS 像素向下取整，再乘 dpr，
 * 所以 { x: 59.5, y: 404.5, width: 81, height: 206.5 } 出来的是 162×412 而不是 162×413；只有整数 CSS 像素的框尺寸才可预测。
 */
function snapToCssPixels(rect: ClipRect): ClipRect {
  const x0 = Math.round(rect.x);
  const y0 = Math.round(rect.y);
  const x1 = Math.round(rect.x + rect.width);
  const y1 = Math.round(rect.y + rect.height);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0, space: 'css-px' };
}

/**
 * 一帧截图的计划：整帧尺寸、局部放大的裁剪框 / 来源 / 倍率 / 应有尺寸。所有尺寸按设备像素核对，不对就抛 CaptureSinkError，什么都不截。
 * 规则：连续帧不许「第二次截图」；裁剪框必须在 css-px / device-px 空间且完全落在视口里；倍率只能是 2 或 3。
 */
export function planFrameShot(input: FrameShotPlanInput): FrameShotPlan {
  if (!Number.isInteger(input.frame) || input.frame < 0) {
    throw new CaptureSinkError('invalid-id', `Frame index must be a non-negative integer, got ${String(input.frame)}`);
  }
  const dpr = positiveFinite(input.dpr, 'dpr');
  const width = positiveFinite(input.viewport.width, 'viewport.width');
  const height = positiveFinite(input.viewport.height, 'viewport.height');
  const expectedWidth = Math.round(width * dpr);
  const expectedHeight = Math.round(height * dpr);

  let detail: PlannedDetail | null = null;
  if (input.detail) {
    const spec = input.detail;
    const source: DetailSource = spec.source ?? (input.continuous ? 'same-bytes' : 'second-screenshot');
    if (input.continuous && source === 'second-screenshot') {
      throw new CaptureSinkError(
        'duplicate',
        `Frame ${input.frame} is a continuous frame: the page is animating, so a second screenshot would be a different render; the detail must be cropped from the first screenshot ('same-bytes')`,
      );
    }
    if (spec.scale !== 2 && spec.scale !== 3) {
      throw new CaptureSinkError('size-mismatch', `Frame ${input.frame} detail scale must be 2 or 3, got ${String(spec.scale)}`);
    }
    const r = spec.rect;
    if (r.space !== 'css-px' && r.space !== 'device-px') {
      throw new CaptureSinkError('out-of-frame', `Frame ${input.frame} detail rect must be in css-px or device-px, got "${String(r.space)}"`);
    }
    const k = r.space === 'css-px' ? 1 : 1 / dpr;
    const cssRect = snapToCssPixels({ x: r.x * k, y: r.y * k, width: r.width * k, height: r.height * k, space: 'css-px' });
    if (![cssRect.x, cssRect.y, cssRect.width, cssRect.height].every(Number.isFinite) || cssRect.width <= 0 || cssRect.height <= 0) {
      throw new CaptureSinkError('out-of-frame', `Frame ${input.frame} detail rect ${r.x},${r.y} ${r.width}x${r.height} (${r.space}) is empty or not finite once aligned to whole CSS pixels`);
    }
    if (cssRect.x < 0 || cssRect.y < 0 || cssRect.x + cssRect.width > width + 1e-9 || cssRect.y + cssRect.height > height + 1e-9) {
      throw new CaptureSinkError(
        'out-of-frame',
        `Frame ${input.frame} detail rect ${cssRect.x},${cssRect.y} ${cssRect.width}x${cssRect.height} (css-px) lies outside the ${width}x${height} viewport`,
      );
    }
    const shotWidth = cssRect.width * dpr;
    const shotHeight = cssRect.height * dpr;
    detail = {
      rect: cssRect,
      scale: spec.scale,
      label: spec.label ?? 'crop',
      source,
      shotWidth,
      shotHeight,
      expectedWidth: shotWidth * spec.scale,
      expectedHeight: shotHeight * spec.scale,
    };
  }

  return { frame: input.frame, continuous: input.continuous, dpr, width, height, expectedWidth, expectedHeight, detail };
}

/** PNG 签名 + IHDR 宽高核对：不是 PNG、宽高和应有尺寸不符都抛错（不把错尺寸的图当成证据） */
export function assertPngSize(bytes: Uint8Array, expectedWidth: number, expectedHeight: number, what: string): { width: number; height: number } {
  const size = readPngSize(bytes);
  if (!size) {
    throw new CaptureSinkError('invalid-png', `${what}: PNG signature or IHDR is missing or truncated`);
  }
  if (size.width !== expectedWidth || size.height !== expectedHeight) {
    throw new CaptureSinkError(
      'size-mismatch',
      `${what}: PNG is ${size.width}x${size.height} device px, expected ${expectedWidth}x${expectedHeight}`,
    );
  }
  return size;
}

/**
 * 截图账本：同一帧号只截一次。固定相位帧允许显式重截（重新 seek 同一相位、之前的图作废时传 reshoot），
 * 连续帧永远拒绝——页面在动，第二次截到的就是另一帧。
 */
export class FrameShotLedger {
  private readonly shot = new Map<number, 'fixed-phase' | 'continuous'>();

  claim(frame: number, continuous: boolean, opts: { reshoot?: boolean } = {}): void {
    const prev = this.shot.get(frame);
    if (prev !== undefined && !(opts.reshoot && prev === 'fixed-phase' && !continuous)) {
      throw new CaptureSinkError(
        'duplicate',
        prev === 'continuous' || continuous
          ? `Frame ${frame} was already shot as a continuous frame: continuous frames are never shot twice`
          : `Frame ${frame} was already shot (pass reshoot to replace a fixed-phase shot)`,
      );
    }
    this.shot.set(frame, continuous ? 'continuous' : 'fixed-phase');
  }
}

/** 录像 id 只能是安全路径段（clips/<id>.webm）：动作名里的其它字符折成 '-' */
export function clipIdFor(actionId: string): string {
  const id = String(actionId)
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+/, '')
    .replace(/-+/g, '-');
  if (!id || id.length > 48) {
    throw new CaptureSinkError('invalid-id', `Clip id derived from "${actionId}" is empty or too long`);
  }
  return id;
}

/** 采集桥 record() 交回的录像形态（motionLab.ts 的 LabClip；bytes 在页面求值里带不回来，只带 base64） */
export interface BridgeClipLike {
  readonly bytesBase64?: string;
  readonly bytes?: Uint8Array;
  readonly mime: 'video/webm' | 'video/mp4';
  readonly frames: ReadonlyArray<{ readonly tMs: number; readonly scheduledMs: number; readonly seq?: number }>;
  readonly nominalFps: number;
  readonly fps: number;
  readonly speed: number;
  readonly cycles: number;
  readonly startedAtMs: number;
  readonly endedAtMs: number;
}

/**
 * 页面里的真实录像 → 协议 ClipData。
 * 帧时序只保留「实际到达时刻 / 计划时刻」：桥给的 seq 只是循环计数（每圈 +1），不是渲染提交号，
 * 带上去会让 sink 按 seq 差算出「零掉帧」；按时刻差估计才是如实的。
 */
export function clipDataFromBridgeClip(clip: BridgeClipLike, what = 'clip'): ClipData {
  const bytes = clip.bytes ?? (clip.bytesBase64 !== undefined ? Uint8Array.from(Buffer.from(clip.bytesBase64, 'base64')) : new Uint8Array(0));
  if (bytes.byteLength === 0) {
    throw new CaptureSinkError('invalid-clip', `${what}: the recording has no bytes`);
  }
  if (!hasVideoContainerMagic(bytes, clip.mime)) {
    throw new CaptureSinkError('invalid-clip', `${what}: bytes do not start with the ${clip.mime} container header`);
  }
  return {
    bytes,
    mime: clip.mime,
    frames: clip.frames.map((f) => ({ tMs: f.tMs, scheduledMs: f.scheduledMs })),
    nominalFps: clip.nominalFps,
    speed: clip.speed,
    startedAtMs: clip.startedAtMs,
    endedAtMs: clip.endedAtMs,
  };
}

export interface ClipTimingSummary {
  readonly frames: number;
  readonly nominalFps: number;
  /** 实测帧率 = 帧数 / 录制时长（桥自己的口径：含首尾给编码器留的余量） */
  readonly measuredFps: number;
  /** 帧到达跨度内的时间戳口径：帧数 / （末帧 − 首帧） */
  readonly arrivalFps: number;
  readonly durationMs: number;
  /**
   * 掉帧总数，按相邻两帧的真实到达间隔估计：间隔超过一个标称帧间隔的那部分就是丢掉的帧。
   * （sink 写进 frame-timing/<id>.json 顶层的 dropped 是按「计划时刻」的差估的，桥的计划时刻逐帧连续，所以那里恒为 0；
   * 真实的掉帧看这里，也写进了那份文件的 meta.timing。）
   */
  readonly droppedFrames: number;
  /** 到达时刻和上一帧相同的「重复帧」数 */
  readonly duplicateFrames: number;
  /** 以首帧到达时刻为基准，比计划时刻晚超过半个帧间隔的帧数 */
  readonly lateFrames: number;
  readonly maxLateMs: number;
  readonly p95LateMs: number;
  readonly interval: { readonly min: number; readonly p50: number; readonly max: number };
}

function percentile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const v = lo === hi ? sorted[lo]! : sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
  return Number(v.toFixed(2));
}

/** 一段录像的帧时序汇总：掉帧 / 重复 / 迟到 / 帧间隔分布，全部从真实到达时刻算 */
export function clipTimingSummary(clip: ClipData): ClipTimingSummary {
  const frames = clip.frames;
  const intervalMs = 1000 / clip.nominalFps;
  const durationMs = Math.max(1, clip.endedAtMs - clip.startedAtMs);
  let dropped = 0;
  let duplicates = 0;
  let late = 0;
  const lateBy: number[] = [];
  const gaps: number[] = [];
  const origin = frames[0]?.tMs ?? 0;
  const originScheduled = frames[0]?.scheduledMs ?? 0;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!;
    // 迟到以首帧到达为基准（编码器启动的余量不算迟到）
    const lag = f.tMs - origin - (f.scheduledMs - originScheduled);
    if (lag > intervalMs / 2) {
      late += 1;
      lateBy.push(lag);
    }
    if (i > 0) {
      const prev = frames[i - 1]!;
      if (f.tMs === prev.tMs) duplicates += 1;
      else {
        const gap = f.tMs - prev.tMs;
        gaps.push(gap);
        dropped += Math.max(0, Math.round(gap / intervalMs) - 1);
      }
    }
  }
  const sortedLate = [...lateBy].sort((a, b) => a - b);
  const sortedGaps = [...gaps].sort((a, b) => a - b);
  const span = frames.length >= 2 ? frames[frames.length - 1]!.tMs - frames[0]!.tMs : 0;
  return {
    frames: frames.length,
    nominalFps: clip.nominalFps,
    measuredFps: Number(((frames.length * 1000) / durationMs).toFixed(2)),
    arrivalFps: span > 0 ? Number((((frames.length - 1) * 1000) / span).toFixed(2)) : 0,
    durationMs: Number(durationMs.toFixed(2)),
    droppedFrames: dropped,
    duplicateFrames: duplicates,
    lateFrames: late,
    maxLateMs: percentile(sortedLate, 1),
    p95LateMs: percentile(sortedLate, 0.95),
    interval: { min: percentile(sortedGaps, 0), p50: percentile(sortedGaps, 0.5), max: percentile(sortedGaps, 1) },
  };
}

/** 慢放的来源：是同一段真实录像放慢，还是用桥以 speed 真实录的第二段；写进产物 meta 和报告，不含糊 */
export type SlowMotionSource = 'second-recording' | 'same-recording';

export function slowMotionNote(speed: number, source: SlowMotionSource): string {
  return source === 'second-recording'
    ? `slow motion ${speed}x: a second real recording made through the lab bridge at speed ${speed} (the motion was re-run at that speed and recorded again; the 1x video was not stretched)`
    : `slow motion ${speed}x: the same 1x real recording played back at ${speed}x`;
}
