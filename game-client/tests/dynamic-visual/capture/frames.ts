/**
 * 60 号 §3 / §4 / §7 的画面落盘口（纯 Node，不依赖浏览器，也不依赖第三方图像库）。
 *
 * - InMemoryCaptureSink：Vitest 单测用。PNG 字节留在内存里，编号、尺寸、sha256 和文件实现走同一段代码，
 *   所以单测里验过的规则在真实落盘时不会变样；
 * - NodeFileCaptureSink：写进 case 目录 frames/000.png、frames/000.detail-<label>.png、clips/<clipId>.webm|mp4、
 *   frame-timing/<clipId>.json，产物路径一律相对 case 目录、正斜杠。
 *
 * 两种实现共同遵守的规则（60 号 §7）：
 * 1. id 确定性：frame:000003（6 位）、frame:000003#<label>（局部放大）、clip:<clipId>@<speed>x、clip-timing:<clipId>；
 * 2. 整帧原图永远保存，局部放大只是额外产物；同一帧不存两次；
 * 3. 不接收路径穿越 / 非法 id（分隔符、"..\"、Windows 保留设备名、结尾的点都拒绝），名字长度有上限、目录只有一层，
 *    产物相对路径不超过 MAX_ARTIFACT_PATH_LENGTH，给 Windows 260 字符预算留余量；
 * 4. PNG 只认签名 + IHDR：宽高（设备像素）必须等于请求的 CSS px × dpr，局部放大必须等于裁剪框 × 倍率；对不上直接拒绝，
 *    不把错尺寸的图当成证据；
 * 5. 不静默覆盖不同的产物：同一路径已有内容时，字节完全相同才算重复写入，不同就报错。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import type {
  ArtifactEntry,
  CaptureSink,
  ClipData,
  ClipRect,
  FrameCaptureRequest,
  Space,
} from '../core/types.js';

export type CaptureErrorCode =
  | 'invalid-id'
  | 'path-traversal'
  | 'invalid-png'
  | 'size-mismatch'
  | 'out-of-frame'
  | 'duplicate'
  | 'overwrite'
  | 'invalid-clip'
  | 'not-begun';

export class CaptureSinkError extends Error {
  readonly code: CaptureErrorCode;

  constructor(code: CaptureErrorCode, message: string) {
    super(message);
    this.name = 'CaptureSinkError';
    this.code = code;
  }
}

/** 帧号在 id 里固定 6 位、在文件名里至少 3 位（超过 999 自然增长，仍是确定值） */
const FRAME_ID_PAD = 6;
const FRAME_FILE_PAD = 3;
const MAX_FRAME = 999_999;
/** clipId / 局部放大标签的长度上限：决定产物相对路径的上限 */
export const MAX_CLIP_ID_LENGTH = 48;
export const MAX_LABEL_LENGTH = 32;
/** 倍率写进文件名时最多 8 个字符（0.25x、0.3333x），再精确的倍率不该出现在路径里 */
const MAX_SPEED_TEXT = 8;
/** 产物相对路径（相对 case 目录）的长度上限：最坏是 clips/<48 字符 clipId>@<8 字符倍率>.webm */
export const MAX_ARTIFACT_PATH_LENGTH = 'clips/'.length + MAX_CLIP_ID_LENGTH + 1 + MAX_SPEED_TEXT + '.webm'.length;

const PNG_SIGNATURE = readonlyBytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EBML_MAGIC = readonlyBytes([0x1a, 0x45, 0xdf, 0xa3]);
/** Windows 把这些名字当设备（CON.txt 也算），不能当文件名 */
const RESERVED_WINDOWS_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function readonlyBytes(values: readonly number[]): Uint8Array {
  return Uint8Array.from(values);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (bytes.byteLength < prefix.byteLength) return false;
  for (let i = 0; i < prefix.byteLength; i++) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * 一个路径段（clipId、局部放大标签、目录名）必须满足的条件。路径穿越在这里就被挡住：
 * 不允许分隔符、反斜杠、冒号、控制字符、前导点，也不允许 ".."、Windows 保留设备名和结尾的点。
 */
export function assertSafeSegment(value: unknown, what: string, maxLen: number): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new CaptureSinkError('invalid-id', `${what} must be a non-empty string`);
  }
  if (value.length > maxLen) {
    throw new CaptureSinkError('invalid-id', `${what} is too long: ${value.length} > ${maxLen} characters`);
  }
  if (!SAFE_SEGMENT.test(value)) {
    throw new CaptureSinkError(
      'path-traversal',
      `${what} "${value}" may only use [A-Za-z0-9._-] and must start with a letter or digit (no path separators, no leading dot)`,
    );
  }
  if (value.includes('..')) {
    throw new CaptureSinkError('path-traversal', `${what} "${value}" must not contain ".."`);
  }
  if (RESERVED_WINDOWS_NAME.test(value)) {
    throw new CaptureSinkError('invalid-id', `${what} "${value}" is a reserved Windows device name`);
  }
  if (/[.]$/.test(value)) {
    throw new CaptureSinkError('invalid-id', `${what} "${value}" must not end with a dot (Windows drops it)`);
  }
  return value;
}

/** 产物路径必须是相对路径、正斜杠、不带 ".."，解析后必须仍在 root 之内（读不受信任的 manifest 时用） */
export function assertRelativePathWithin(root: string, relPath: string, what: string): string {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    throw new CaptureSinkError('path-traversal', `${what} path must be a non-empty string`);
  }
  if (relPath.includes('\\') || relPath.includes('\0') || relPath.includes(':')) {
    throw new CaptureSinkError('path-traversal', `${what} path "${relPath}" must use forward slashes and no drive or colon`);
  }
  if (relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath)) {
    throw new CaptureSinkError('path-traversal', `${what} path "${relPath}" must be relative`);
  }
  const segments = relPath.split('/');
  if (segments.some((s) => s.length === 0 || s === '.' || s === '..')) {
    throw new CaptureSinkError('path-traversal', `${what} path "${relPath}" contains an empty, "." or ".." segment`);
  }
  const rootAbs = resolve(root);
  const abs = resolve(rootAbs, relPath);
  if (abs !== rootAbs && !abs.startsWith(rootAbs.endsWith(sep) ? rootAbs : rootAbs + sep)) {
    throw new CaptureSinkError('path-traversal', `${what} path "${relPath}" escapes ${rootAbs}`);
  }
  return relPath;
}

/** 读 PNG 的签名和 IHDR：不是 PNG、被截断、宽高为 0 都返回 null（不抛异常，调用方决定怎么报） */
export function readPngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 33) return null;
  if (!startsWith(bytes, PNG_SIGNATURE)) return null;
  // 第一块必须是 IHDR：长度 13、类型 "IHDR"
  if (bytes[8] !== 0 || bytes[9] !== 0 || bytes[10] !== 0 || bytes[11] !== 13) return null;
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset + 16, 8);
  const width = view.getUint32(0);
  const height = view.getUint32(4);
  if (width === 0 || height === 0) return null;
  return { width, height };
}

/** 视频容器的魔数：webm 以 EBML 头开始，mp4 第 4 字节起是 "ftyp"（截断的、拿 HTML 报错页冒充的都会被挡住） */
export function hasVideoContainerMagic(bytes: Uint8Array, mime: ClipData['mime']): boolean {
  if (!(bytes instanceof Uint8Array)) return false;
  if (mime === 'video/webm') return startsWith(bytes, EBML_MAGIC);
  return (
    bytes.byteLength >= 8 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  );
}

function isPositiveFinite(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0;
}

/** 倍率写进文件名：整数原样，小数最多 4 位小数（0.25x、0.3333x），超过 8 个字符的倍率不接受 */
export function formatSpeed(speed: number): string {
  const text = `${Number.isInteger(speed) ? String(speed) : String(Number(speed.toFixed(4)))}x`;
  if (text.length > MAX_SPEED_TEXT) {
    throw new CaptureSinkError('invalid-clip', `Clip speed ${speed} does not fit in a ${MAX_SPEED_TEXT}-character file name`);
  }
  return text;
}

export function frameArtifactId(frame: number): string {
  return `frame:${String(frame).padStart(FRAME_ID_PAD, '0')}`;
}

export function frameFileName(frame: number): string {
  return `frames/${String(frame).padStart(FRAME_FILE_PAD, '0')}.png`;
}

export function detailArtifactId(frame: number, label: string): string {
  return `${frameArtifactId(frame)}#${label}`;
}

export function clipArtifactId(clipId: string, speed: number): string {
  return `clip:${clipId}@${formatSpeed(speed)}`;
}

export function clipTimingArtifactId(clipId: string): string {
  return `clip-timing:${clipId}`;
}

function devicePxPerUnit(space: Space, dpr: number, what: string): number {
  if (space === 'css-px') return dpr;
  if (space === 'device-px') return 1;
  // svg / world 的裁剪框要经相机和 viewBox 才能换成像素，sink 没有这些信息：不接受，调用方先显式换算
  throw new CaptureSinkError('out-of-frame', `${what} must be in css-px or device-px, got "${space}"`);
}

interface PlannedDetail {
  readonly label: string;
  readonly id: string;
  readonly fileName: string;
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly rect: ClipRect;
  readonly scale: number;
}

interface PlannedFrame {
  readonly frame: number;
  readonly id: string;
  readonly fileName: string;
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly tMs: number;
  readonly renderSeq?: number;
  readonly viewport?: ClipRect;
  readonly detail?: PlannedDetail;
}

/** 校验并换算一帧请求：所有尺寸都换成设备像素再比，不对就抛错，什么都不写 */
function planFrame(req: FrameCaptureRequest, dpr: number): PlannedFrame {
  if (!Number.isInteger(req.frame) || req.frame < 0 || req.frame > MAX_FRAME) {
    throw new CaptureSinkError('invalid-id', `Frame index must be an integer in [0, ${MAX_FRAME}], got ${String(req.frame)}`);
  }
  if (!Number.isFinite(req.tMs) || req.tMs < 0) {
    throw new CaptureSinkError('invalid-id', `Frame ${req.frame}: tMs must be a non-negative finite number, got ${String(req.tMs)}`);
  }
  if (!isPositiveFinite(req.width) || !isPositiveFinite(req.height)) {
    throw new CaptureSinkError('size-mismatch', `Frame ${req.frame}: width/height must be positive finite CSS px`);
  }
  if (req.renderSeq !== undefined && !Number.isInteger(req.renderSeq)) {
    throw new CaptureSinkError('invalid-id', `Frame ${req.frame}: renderSeq must be an integer`);
  }
  const expectedWidth = Math.round(req.width * dpr);
  const expectedHeight = Math.round(req.height * dpr);
  const size = readPngSize(req.png);
  if (!size) {
    throw new CaptureSinkError('invalid-png', `Frame ${req.frame}: PNG signature or IHDR is missing or truncated`);
  }
  if (size.width !== expectedWidth || size.height !== expectedHeight) {
    throw new CaptureSinkError(
      'size-mismatch',
      `Frame ${req.frame}: PNG is ${size.width}x${size.height} device px, but the request is ${req.width}x${req.height} CSS px x dpr ${dpr} = ${expectedWidth}x${expectedHeight}`,
    );
  }
  if (req.phase !== undefined && !Number.isFinite(req.phase)) {
    throw new CaptureSinkError('invalid-id', `Frame ${req.frame}: phase must be finite`);
  }
  if (req.cycle !== undefined && !Number.isFinite(req.cycle)) {
    throw new CaptureSinkError('invalid-id', `Frame ${req.frame}: cycle must be finite`);
  }

  if (req.viewport) {
    const vp = req.viewport;
    devicePxPerUnit(vp.space, dpr, `Frame ${req.frame} viewport`);
    if (!isPositiveFinite(vp.width) || !isPositiveFinite(vp.height) || !Number.isFinite(vp.x) || !Number.isFinite(vp.y)) {
      throw new CaptureSinkError('out-of-frame', `Frame ${req.frame}: viewport must have finite x/y and positive width/height`);
    }
  }

  let detail: PlannedDetail | undefined;
  if (req.detail) {
    const d = req.detail;
    const label = assertSafeSegment(d.label ?? 'crop', `Frame ${req.frame} detail label`, MAX_LABEL_LENGTH);
    if (!isPositiveFinite(d.scale)) {
      throw new CaptureSinkError('size-mismatch', `Frame ${req.frame} detail "${label}": scale must be positive`);
    }
    const perUnit = devicePxPerUnit(d.rect.space, dpr, `Frame ${req.frame} detail "${label}" rect`);
    const rect = d.rect;
    if (!isPositiveFinite(rect.width) || !isPositiveFinite(rect.height) || !Number.isFinite(rect.x) || !Number.isFinite(rect.y)) {
      throw new CaptureSinkError('out-of-frame', `Frame ${req.frame} detail "${label}": rect must have finite x/y and positive width/height`);
    }
    // 裁剪框必须落在整帧里（单位按 rect.space）：靠放大窗口把裁切换成「没裁切」是不允许的
    const frameWidthUnits = Math.round(req.width * dpr) / perUnit;
    const frameHeightUnits = Math.round(req.height * dpr) / perUnit;
    if (rect.x < -1e-6 || rect.y < -1e-6 || rect.x + rect.width > frameWidthUnits + 1e-6 || rect.y + rect.height > frameHeightUnits + 1e-6) {
      throw new CaptureSinkError(
        'out-of-frame',
        `Frame ${req.frame} detail "${label}": rect ${rect.x},${rect.y} ${rect.width}x${rect.height} (${rect.space}) lies outside the ${frameWidthUnits}x${frameHeightUnits} frame`,
      );
    }
    const detailWidth = Math.round(rect.width * perUnit * d.scale);
    const detailHeight = Math.round(rect.height * perUnit * d.scale);
    const detailSize = readPngSize(d.png);
    if (!detailSize) {
      throw new CaptureSinkError('invalid-png', `Frame ${req.frame} detail "${label}": PNG signature or IHDR is missing or truncated`);
    }
    if (detailSize.width !== detailWidth || detailSize.height !== detailHeight) {
      throw new CaptureSinkError(
        'size-mismatch',
        `Frame ${req.frame} detail "${label}": PNG is ${detailSize.width}x${detailSize.height}, but rect ${rect.width}x${rect.height} ${rect.space} x ${d.scale}x = ${detailWidth}x${detailHeight} device px`,
      );
    }
    const fileLabel = String(req.frame).padStart(FRAME_FILE_PAD, '0');
    detail = {
      label,
      id: detailArtifactId(req.frame, label),
      fileName: `frames/${fileLabel}.detail-${label}.png`,
      bytes: d.png,
      width: detailWidth,
      height: detailHeight,
      rect,
      scale: d.scale,
    };
  }

  return {
    frame: req.frame,
    id: frameArtifactId(req.frame),
    fileName: frameFileName(req.frame),
    bytes: req.png,
    width: expectedWidth,
    height: expectedHeight,
    tMs: req.tMs,
    renderSeq: req.renderSeq,
    viewport: req.viewport,
    detail,
  };
}

interface ClipTimingFile {
  clipId: string;
  mime: string;
  nominalFps: number;
  startedAtMs: number;
  endedAtMs: number;
  frameCount: number;
  /** 整段丢掉的帧数：有 seq 按 seq 差，没有就按相邻两帧的真实到达间隔估计（见 droppedFrames） */
  dropped: number;
  frames: Array<{ tMs: number; scheduledMs: number; seq?: number; droppedBefore: number }>;
  meta?: Record<string, unknown>;
}

/** JSON 里不允许 NaN / Infinity（它们会被悄悄写成 null）：有的话直接报错 */
function stringifyDeterministic(value: unknown, what: string): string {
  return JSON.stringify(
    value,
    (_key, v: unknown) => {
      if (typeof v === 'number' && !Number.isFinite(v)) {
        throw new CaptureSinkError('invalid-clip', `${what} contains a non-finite number`);
      }
      return v;
    },
    2,
  );
}

function validateClip(clip: ClipData, clipId: string): void {
  if (!(clip.bytes instanceof Uint8Array) || clip.bytes.byteLength === 0) {
    throw new CaptureSinkError('invalid-clip', `Clip "${clipId}" has no bytes`);
  }
  if (clip.mime !== 'video/webm' && clip.mime !== 'video/mp4') {
    throw new CaptureSinkError('invalid-clip', `Clip "${clipId}" mime must be video/webm or video/mp4, got "${String(clip.mime)}"`);
  }
  if (!hasVideoContainerMagic(clip.bytes, clip.mime)) {
    throw new CaptureSinkError('invalid-clip', `Clip "${clipId}" bytes do not start with the ${clip.mime} container header`);
  }
  if (!isPositiveFinite(clip.nominalFps)) {
    throw new CaptureSinkError('invalid-clip', `Clip "${clipId}" nominalFps must be positive, got ${String(clip.nominalFps)}`);
  }
  if (!isPositiveFinite(clip.speed)) {
    throw new CaptureSinkError('invalid-clip', `Clip "${clipId}" speed must be positive, got ${String(clip.speed)}`);
  }
  if (!Number.isFinite(clip.startedAtMs) || !Number.isFinite(clip.endedAtMs) || clip.endedAtMs < clip.startedAtMs) {
    throw new CaptureSinkError('invalid-clip', `Clip "${clipId}" needs finite startedAtMs <= endedAtMs`);
  }
  if (!Array.isArray(clip.frames) || clip.frames.length === 0) {
    throw new CaptureSinkError('invalid-clip', `Clip "${clipId}" has no frame timing`);
  }
  let lastT = -Infinity;
  let lastS = -Infinity;
  let lastSeq = -Infinity;
  clip.frames.forEach((f, i) => {
    if (!f || !Number.isFinite(f.tMs) || f.tMs < 0 || !Number.isFinite(f.scheduledMs) || f.scheduledMs < 0) {
      throw new CaptureSinkError('invalid-clip', `Clip "${clipId}" frame ${i} needs finite non-negative tMs and scheduledMs`);
    }
    if (f.tMs < lastT || f.scheduledMs < lastS) {
      throw new CaptureSinkError('invalid-clip', `Clip "${clipId}" frame ${i} timing goes backwards`);
    }
    if (f.seq !== undefined) {
      if (!Number.isInteger(f.seq) || f.seq < lastSeq) {
        throw new CaptureSinkError('invalid-clip', `Clip "${clipId}" frame ${i} has a non-monotonic seq`);
      }
      lastSeq = f.seq;
    }
    lastT = f.tMs;
    lastS = f.scheduledMs;
  });
}

/**
 * 由帧时序推出每帧之前丢掉的帧数：有 seq 按 seq 差；没有 seq 按相邻两帧的真实到达间隔（tMs）估计——
 * 间隔里装得下几个标称帧间隔，多出来的就是丢掉的帧。和 capture/recording.ts 的 clipTimingSummary 是同一个算法：
 * frame-timing/<id>.json 顶层的 dropped、每帧的 droppedBefore 必须和报告里那段录像的掉帧数一致。
 *
 * 不能按 scheduledMs 的差估：采集桥（motionLab.ts recordClip）的计划时刻是逐帧连续的（第 i 帧计划在 i × 1000 / fps），
 * 哪怕两帧实际隔了 80ms 计划差也只是一个帧间隔——按它算这段录像永远「零掉帧」，文件里的数字就不是实测值。
 * 到达时刻相同的重复帧间隔为 0，不记掉帧（clipTimingSummary 把它们单独算成 duplicateFrames）。
 */
export function droppedFrames(frames: readonly { tMs: number; scheduledMs: number; seq?: number }[], nominalFps: number): number[] {
  const interval = 1000 / nominalFps;
  return frames.map((f, i) => {
    const prev = frames[i - 1];
    if (!prev) return 0;
    if (f.seq !== undefined && prev.seq !== undefined) return Math.max(0, f.seq - prev.seq - 1);
    return Math.max(0, Math.round((f.tMs - prev.tMs) / interval) - 1);
  });
}

interface ClipState {
  active: boolean;
  meta?: Record<string, unknown>;
  /** 已经交过的倍率（同一真实录像的慢放是派生：同一 clipId 可以按不同倍率再交一次） */
  speeds: Set<number>;
  /** 第一次落盘的时序文件内容：之后的倍率变体必须和它相同（同一份录像），否则拒绝 */
  timingJson?: string;
}

/** 两种 sink 的公共部分：校验、编号、去重、哈希；子类只决定字节存到哪 */
abstract class BaseCaptureSink implements CaptureSink {
  readonly dpr: number;
  private readonly framesSeen = new Set<number>();
  private readonly clips = new Map<string, ClipState>();
  private readonly entries: ArtifactEntry[] = [];

  constructor(opts: CaptureSinkOptions = {}) {
    if (opts.dpr !== undefined && !isPositiveFinite(opts.dpr)) {
      throw new CaptureSinkError('invalid-id', `dpr must be a positive finite number, got ${String(opts.dpr)}`);
    }
    this.dpr = opts.dpr ?? 1;
  }

  /** 到目前为止写下的全部产物（按写入顺序；runner 原样放进 CaseRunReport.artifacts） */
  get artifacts(): readonly ArtifactEntry[] {
    return this.entries;
  }

  saveFrame(req: FrameCaptureRequest): ArtifactEntry {
    const plan = planFrame(req, this.dpr);
    if (this.framesSeen.has(plan.frame)) {
      throw new CaptureSinkError('duplicate', `Frame ${plan.frame} was already saved as ${frameFileName(plan.frame)}`);
    }
    // 先把整帧写下去，再写局部放大：局部放大只是附加产物，整帧原图永远在
    this.write(plan.fileName, plan.bytes);
    const frameEntry: ArtifactEntry = {
      id: plan.id,
      kind: 'frame',
      path: plan.fileName,
      sizeBytes: plan.bytes.byteLength,
      sha256: sha256Hex(plan.bytes),
      frame: plan.frame,
      tMs: plan.tMs,
      mime: 'image/png',
      width: plan.width,
      height: plan.height,
      ...this.captureMeta(plan),
    };
    this.entries.push(frameEntry);
    if (plan.detail) {
      const d = plan.detail;
      this.write(d.fileName, d.bytes);
      this.entries.push({
        id: d.id,
        kind: 'frame-detail',
        path: d.fileName,
        sizeBytes: d.bytes.byteLength,
        sha256: sha256Hex(d.bytes),
        frame: plan.frame,
        tMs: plan.tMs,
        mime: 'image/png',
        width: d.width,
        height: d.height,
        ...this.captureMeta(plan, d),
      });
    }
    this.framesSeen.add(plan.frame);
    return frameEntry;
  }

  /** 60.2.0 的 ArtifactEntry 没有变换字段：这里以扩展字段的形式把截图坐标系（dpr、视口裁剪、局部放大框）随产物保存 */
  private captureMeta(plan: PlannedFrame, detail?: PlannedDetail): CaptureArtifactMeta {
    const meta: CaptureArtifactMeta = { dpr: this.dpr };
    if (plan.renderSeq !== undefined) meta.renderSeq = plan.renderSeq;
    if (plan.viewport) meta.viewport = { ...plan.viewport };
    if (detail) {
      meta.detailRect = { ...detail.rect };
      meta.scale = detail.scale;
      meta.label = detail.label;
    }
    return meta;
  }

  beginClip(clipId: string, meta?: Record<string, unknown>): void {
    const id = assertSafeSegment(clipId, 'clipId', MAX_CLIP_ID_LENGTH);
    if (meta !== undefined) {
      if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) {
        throw new CaptureSinkError('invalid-clip', `Clip "${id}" meta must be an object`);
      }
      stringifyDeterministic(meta, `Clip "${id}" meta`);
    }
    this.clips.set(id, { active: true, meta, speeds: new Set<number>() });
  }

  endClip(clipId: string, clip: ClipData): ArtifactEntry {
    const id = assertSafeSegment(clipId, 'clipId', MAX_CLIP_ID_LENGTH);
    const state = this.clips.get(id);
    if (!state) {
      throw new CaptureSinkError('not-begun', `Clip "${id}" was not begun (call beginClip first)`);
    }
    validateClip(clip, id);
    if (state.speeds.has(clip.speed)) {
      throw new CaptureSinkError('duplicate', `Clip "${id}" was already ended at speed ${clip.speed}`);
    }
    const speedText = formatSpeed(clip.speed);
    const dropped = droppedFrames(clip.frames, clip.nominalFps);
    const timing: ClipTimingFile = {
      clipId: id,
      mime: clip.mime,
      nominalFps: clip.nominalFps,
      startedAtMs: clip.startedAtMs,
      endedAtMs: clip.endedAtMs,
      frameCount: clip.frames.length,
      dropped: dropped.reduce((a, b) => a + b, 0),
      frames: clip.frames.map((f, i) => ({
        tMs: f.tMs,
        scheduledMs: f.scheduledMs,
        ...(f.seq !== undefined ? { seq: f.seq } : {}),
        droppedBefore: dropped[i]!,
      })),
      ...(state.meta ? { meta: state.meta } : {}),
    };
    const timingJson = `${stringifyDeterministic(timing, `Clip "${id}" timing`)}\n`;
    if (state.timingJson !== undefined && state.timingJson !== timingJson) {
      throw new CaptureSinkError('overwrite', `Clip "${id}" speed ${clip.speed} carries a different recording than the one already saved`);
    }
    const timingPath = `frame-timing/${id}.json`;
    const timingBytes = new TextEncoder().encode(timingJson);
    this.write(timingPath, timingBytes);
    if (state.timingJson === undefined) {
      state.timingJson = timingJson;
      this.entries.push({
        id: clipTimingArtifactId(id),
        kind: 'frame-timing',
        path: timingPath,
        sizeBytes: timingBytes.byteLength,
        sha256: sha256Hex(timingBytes),
        clipId: id,
        tMs: clip.startedAtMs,
        mime: 'application/json',
      });
    }
    // 1× 用原名 clips/<clipId>.webm；慢放等派生倍率带 @<speed>x，不互相覆盖
    const ext = clip.mime === 'video/webm' ? 'webm' : 'mp4';
    const videoPath = `clips/${id}${clip.speed === 1 ? '' : `@${speedText}`}.${ext}`;
    this.write(videoPath, clip.bytes);
    const entry: ArtifactEntry = {
      id: clipArtifactId(id, clip.speed),
      kind: 'video',
      path: videoPath,
      sizeBytes: clip.bytes.byteLength,
      sha256: sha256Hex(clip.bytes),
      clipId: id,
      tMs: clip.startedAtMs,
      mime: clip.mime,
      fps: clip.nominalFps,
      speed: clip.speed,
    };
    this.entries.push(entry);
    state.speeds.add(clip.speed);
    state.active = false;
    return entry;
  }

  protected abstract write(relPath: string, bytes: Uint8Array): void;
}

export interface CaptureSinkOptions {
  /** 设备像素比：device-px = css-px × dpr；Playwright 默认截图就是设备像素 */
  dpr?: number;
}

/** ArtifactEntry 的截图变换字段（sink 额外附带的；manifest 读回时按白名单放行） */
export interface CaptureArtifactMeta {
  dpr: number;
  renderSeq?: number;
  viewport?: ClipRect;
  detailRect?: ClipRect;
  scale?: number;
  label?: string;
}

export type CaptureArtifactEntry = ArtifactEntry & CaptureArtifactMeta;

/** Vitest 用的内存实现：字节按相对路径存在 Map 里，规则和文件实现完全一致 */
export class InMemoryCaptureSink extends BaseCaptureSink {
  private readonly store = new Map<string, Uint8Array>();

  protected write(relPath: string, bytes: Uint8Array): void {
    const prev = this.store.get(relPath);
    if (prev) {
      if (bytesEqual(prev, bytes)) return;
      throw new CaptureSinkError('overwrite', `Refusing to overwrite "${relPath}" with different content`);
    }
    this.store.set(relPath, bytes.slice());
  }

  files(): ReadonlyMap<string, Uint8Array> {
    return this.store;
  }

  bytes(path: string): Uint8Array | undefined {
    return this.store.get(path);
  }

  /** 按产物条目取字节（整帧 PNG、局部放大、录像、时序 JSON 都能取） */
  bytesOf(entry: ArtifactEntry): Uint8Array | undefined {
    return this.store.get(entry.path);
  }
}

/** 真实落盘的实现：case 目录下 frames/、clips/、frame-timing/ 三层各只有一级子目录 */
export class NodeFileCaptureSink extends BaseCaptureSink {
  readonly caseDir: string;

  constructor(caseDir: string, opts: CaptureSinkOptions = {}) {
    super(opts);
    this.caseDir = resolve(caseDir);
  }

  protected write(relPath: string, bytes: Uint8Array): void {
    assertRelativePathWithin(this.caseDir, relPath, 'Artifact');
    const abs = resolve(this.caseDir, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    if (existsSync(abs)) {
      if (bytesEqual(readFileSync(abs), bytes)) return;
      throw new CaptureSinkError('overwrite', `Refusing to overwrite "${relPath}" with different content`);
    }
    writeFileSync(abs, bytes);
  }

  absolutePath(entry: ArtifactEntry): string {
    return resolve(this.caseDir, assertRelativePathWithin(this.caseDir, entry.path, 'Artifact'));
  }
}
