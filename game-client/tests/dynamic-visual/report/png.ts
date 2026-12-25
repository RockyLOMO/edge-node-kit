/**
 * 60 号 §7：报告派生图（联系表、局部无损放大）用的最小 PNG 编解码，纯 Node（node:zlib），不引入第三方图像库。
 *
 * 接受的输入只有一种——Playwright `page.screenshot({ type: 'png' })` 产出的格式：
 *   8 位 / 通道，颜色类型 2（RGB）或 6（RGBA），压缩方法 0、过滤方法 0、非隔行（interlace = 0）。
 * 其它一律显式拒绝（PngError 带原因）：调色板（类型 3）、灰度（类型 0 / 4）、16 位、Adam7 隔行、tRNS。
 * 不做静默转换——「悄悄转过的图」和「证据原图」不是同一张图；真要转，由调用方显式转并留下记录。
 * CRC 不符、截断、IDAT 解不开、未知过滤类型同样报错，绝不返回半张图。
 *
 * 编码只产出上面这一种格式（8 位 RGB / RGBA、非隔行），每行在 None / Sub / Up 三种过滤里选绝对值和最小的那种
 * （和 libpng 的 MSAD 启发式一致）：解码端零成本，联系表体积明显更小；同一输入编码结果确定，派生图的哈希可复现。
 */
import { deflateSync, inflateSync } from 'node:zlib';

export type PngErrorCode = 'not-png' | 'truncated' | 'unsupported' | 'corrupt';

export class PngError extends Error {
  readonly code: PngErrorCode;

  constructor(code: PngErrorCode, message: string) {
    super(message);
    this.name = 'PngError';
    this.code = code;
  }
}

export interface RasterImage {
  readonly width: number;
  readonly height: number;
  readonly channels: 3 | 4;
  /** 行主序，长度 = width × height × channels */
  readonly data: Uint8Array;
}

export type Rgba = readonly [number, number, number, number];

const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** 16.8 MP：超过这个尺寸的截图在联系表里没有意义，也避免积分和溢出 */
export const MAX_RASTER_PIXELS = 16_777_216;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const hex8 = (n: number): string => n.toString(16).padStart(8, '0');

function ascii(bytes: Uint8Array, start: number, length: number): string {
  let out = '';
  for (let i = start; i < start + length; i++) out += String.fromCharCode(bytes[i]!);
  return out;
}

interface Ihdr {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  compression: number;
  filter: number;
  interlace: number;
}

const COLOR_TYPE_NAMES: Readonly<Record<number, string>> = {
  0: 'grayscale (color type 0)',
  2: 'RGB (color type 2)',
  3: 'palette (color type 3)',
  4: 'grayscale + alpha (color type 4)',
  6: 'RGBA (color type 6)',
};

function checkRasterShape(width: number, height: number, channels: 3 | 4, data: Uint8Array): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`raster dimensions must be positive integers, got ${width}x${height}`);
  }
  if (width * height > MAX_RASTER_PIXELS) throw new RangeError(`raster ${width}x${height} exceeds ${MAX_RASTER_PIXELS} pixels`);
  if (channels !== 3 && channels !== 4) throw new RangeError(`channels must be 3 or 4, got ${String(channels)}`);
  if (!(data instanceof Uint8Array) || data.byteLength !== width * height * channels) {
    throw new RangeError(`raster data must hold width × height × channels = ${width * height * channels} bytes, got ${data?.byteLength ?? 'n/a'}`);
  }
}

/** 只看头：返回 IHDR 的字段（不校验是否受支持），不是 PNG / 头被截断返回 null */
export function readPngHeader(bytes: Uint8Array): Ihdr | null {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 33) return null;
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  if (bytes[8] !== 0 || bytes[9] !== 0 || bytes[10] !== 0 || bytes[11] !== 13) return null;
  if (ascii(bytes, 12, 4) !== 'IHDR') return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset + 16, 13);
  return {
    width: view.getUint32(0),
    height: view.getUint32(4),
    bitDepth: view.getUint8(8),
    colorType: view.getUint8(9),
    compression: view.getUint8(10),
    filter: view.getUint8(11),
    interlace: view.getUint8(12),
  };
}

/** 解码整张图：签名、逐块 CRC、IHDR 限制、IDAT 解压、反过滤；任何问题抛 PngError */
export function decodePng(bytes: Uint8Array): RasterImage {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 8 || !PNG_SIGNATURE.every((b, i) => bytes[i] === b)) {
    throw new PngError('not-png', 'not a PNG: the 8-byte signature is missing (expected the format Playwright screenshots produce)');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8;
  let header: Ihdr | null = null;
  let headerSeen = false;
  let idatSeen = false;
  let iendSeen = false;
  const idat: Uint8Array[] = [];
  let idatLength = 0;
  while (pos < bytes.byteLength) {
    if (pos + 12 > bytes.byteLength) throw new PngError('truncated', `chunk header at byte ${pos} is cut off`);
    const length = view.getUint32(pos);
    const type = ascii(bytes, pos + 4, 4);
    if (length > 0x7fffffff || pos + 12 + length > bytes.byteLength) throw new PngError('truncated', `chunk ${type} claims ${length} bytes but the file ends early`);
    const stored = view.getUint32(pos + 8 + length);
    const actual = crc32(bytes, pos + 4, pos + 8 + length);
    if (stored !== actual) throw new PngError('corrupt', `chunk ${type}: CRC mismatch (stored ${hex8(stored)}, computed ${hex8(actual)})`);
    const data = bytes.subarray(pos + 8, pos + 8 + length);
    switch (type) {
      case 'IHDR':
        if (headerSeen) throw new PngError('corrupt', 'duplicate IHDR chunk');
        if (length !== 13) throw new PngError('corrupt', `IHDR must be 13 bytes, got ${length}`);
        header = readPngHeader(bytes);
        headerSeen = true;
        break;
      case 'IDAT':
        if (!headerSeen) throw new PngError('corrupt', 'IDAT before IHDR');
        idat.push(data);
        idatLength += length;
        idatSeen = true;
        break;
      case 'IEND':
        iendSeen = true;
        break;
      case 'PLTE':
        // 真彩图的 PLTE 只是「建议调色板」，解码不用；下面 colorType 3 会整体拒绝
        break;
      case 'tRNS':
        throw new PngError('unsupported', 'tRNS chunk is not supported: transparency would have to be converted, re-encode as RGBA instead');
      default:
        // sRGB / gAMA / pHYs / tEXt 等辅助块不影响像素，跳过
        break;
    }
    pos += 12 + length;
    if (iendSeen) break;
  }
  if (!header || !headerSeen) throw new PngError('corrupt', 'IHDR chunk is missing');
  if (!iendSeen) throw new PngError('truncated', 'IEND chunk is missing');
  if (!idatSeen) throw new PngError('truncated', 'IDAT chunk is missing: the file holds no pixel data');
  if (header.width === 0 || header.height === 0) throw new PngError('corrupt', `IHDR declares an empty image ${header.width}x${header.height}`);
  if (header.width * header.height > MAX_RASTER_PIXELS) throw new PngError('unsupported', `${header.width}x${header.height} exceeds ${MAX_RASTER_PIXELS} pixels`);
  if (header.interlace !== 0) {
    throw new PngError('unsupported', `interlaced PNG (method ${header.interlace}, Adam7) is not supported: Playwright screenshots are non-interlaced`);
  }
  if (header.compression !== 0 || header.filter !== 0) {
    throw new PngError('unsupported', `compression method ${header.compression} / filter method ${header.filter} are not supported (only 0 / 0)`);
  }
  if (header.bitDepth !== 8) {
    throw new PngError('unsupported', `${header.bitDepth}-bit PNG is not supported (only 8 bits per channel, as Playwright screenshots use)`);
  }
  if (header.colorType !== 2 && header.colorType !== 6) {
    throw new PngError(
      'unsupported',
      `${COLOR_TYPE_NAMES[header.colorType] ?? `unknown color type ${header.colorType}`} is not supported: re-encode as 8-bit RGB or RGBA (no silent conversion)`,
    );
  }
  const channels: 3 | 4 = header.colorType === 6 ? 4 : 3;
  const expected = (header.width * channels + 1) * header.height;
  let raw: Uint8Array;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0]! : Buffer.concat(idat.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))));
  } catch (err) {
    throw new PngError('corrupt', `IDAT does not inflate: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (raw.byteLength < expected) throw new PngError('truncated', `pixel data is ${raw.byteLength} bytes, expected ${expected} for ${header.width}x${header.height}`);
  if (raw.byteLength > expected) throw new PngError('corrupt', `pixel data is ${raw.byteLength} bytes, expected ${expected}: extra data after the last scanline`);
  return { width: header.width, height: header.height, channels, data: unfilter(raw, header.width, header.height, channels) };
}

function unfilter(raw: Uint8Array, width: number, height: number, channels: 3 | 4): Uint8Array {
  const stride = width * channels;
  const out = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart]!;
    if (filter > 4) throw new PngError('corrupt', `unknown scanline filter type ${filter} at row ${y}`);
    const src = rowStart + 1;
    const dst = y * stride;
    const prev = y > 0 ? dst - stride : -1;
    switch (filter) {
      case 0:
        out.set(raw.subarray(src, src + stride), dst);
        break;
      case 1:
        for (let x = 0; x < stride; x++) out[dst + x] = (raw[src + x]! + (x >= channels ? out[dst + x - channels]! : 0)) & 0xff;
        break;
      case 2:
        for (let x = 0; x < stride; x++) out[dst + x] = (raw[src + x]! + (prev >= 0 ? out[prev + x]! : 0)) & 0xff;
        break;
      case 3:
        for (let x = 0; x < stride; x++) {
          const a = x >= channels ? out[dst + x - channels]! : 0;
          const b = prev >= 0 ? out[prev + x]! : 0;
          out[dst + x] = (raw[src + x]! + ((a + b) >> 1)) & 0xff;
        }
        break;
      default:
        for (let x = 0; x < stride; x++) {
          const a = x >= channels ? out[dst + x - channels]! : 0;
          const b = prev >= 0 ? out[prev + x]! : 0;
          const c = prev >= 0 && x >= channels ? out[prev + x - channels]! : 0;
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          out[dst + x] = (raw[src + x]! + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
        }
    }
  }
  return out;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.byteLength + 12);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.byteLength);
  out.set(Uint8Array.from(type, (ch) => ch.charCodeAt(0)), 4);
  out.set(data, 8);
  view.setUint32(8 + data.byteLength, crc32(out, 4, 8 + data.byteLength));
  return out;
}

/** 编码 8 位 RGB / RGBA、非隔行 PNG；同一输入字节完全一致 */
export function encodePng(img: RasterImage, opts: { level?: number } = {}): Uint8Array {
  const { width, height, channels, data } = img;
  checkRasterShape(width, height, channels, data);
  const stride = width * channels;
  const filtered = new Uint8Array((stride + 1) * height);
  const candidates = [new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride)];
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    const prev = (y - 1) * stride;
    let best = 0;
    let bestScore = Infinity;
    for (let f = 0; f < 3; f++) {
      const cand = candidates[f]!;
      let score = 0;
      for (let x = 0; x < stride; x++) {
        const v =
          f === 0
            ? data[row + x]!
            : f === 1
              ? (data[row + x]! - (x >= channels ? data[row + x - channels]! : 0)) & 0xff
              : (data[row + x]! - (y > 0 ? data[prev + x]! : 0)) & 0xff;
        cand[x] = v;
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) {
        bestScore = score;
        best = f;
      }
    }
    const out = y * (stride + 1);
    filtered[out] = best;
    filtered.set(candidates[best], out + 1);
  }
  const ihdr = new Uint8Array(13);
  const hv = new DataView(ihdr.buffer);
  hv.setUint32(0, width);
  hv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = channels === 4 ? 6 : 2;
  const idat = new Uint8Array(deflateSync(filtered, { level: opts.level ?? 6 }));
  const out = new Uint8Array(PNG_SIGNATURE.byteLength + (12 + ihdr.byteLength) + (12 + idat.byteLength) + 12);
  let pos = 0;
  const put = (part: Uint8Array): void => {
    out.set(part, pos);
    pos += part.byteLength;
  };
  put(PNG_SIGNATURE);
  put(pngChunk('IHDR', ihdr));
  put(pngChunk('IDAT', idat));
  put(pngChunk('IEND', new Uint8Array(0)));
  return out;
}

// ---------------------------------------------------------------------------
// 栅格操作（都是派生图的合成用；原图字节从不被修改）
// ---------------------------------------------------------------------------

/** 新建 RGBA 画布，整张填一种颜色 */
export function createImage(width: number, height: number, fill: Rgba = [0, 0, 0, 255]): RasterImage {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || width * height > MAX_RASTER_PIXELS) {
    throw new RangeError(`canvas dimensions must be positive integers within ${MAX_RASTER_PIXELS} pixels, got ${width}x${height}`);
  }
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.byteLength; i += 4) {
    data[i] = fill[0];
    data[i + 1] = fill[1];
    data[i + 2] = fill[2];
    data[i + 3] = fill[3];
  }
  return { width, height, channels: 4, data };
}

/** RGB → RGBA（alpha 全 255）；已是 RGBA 原样返回 */
export function toRGBA(img: RasterImage): RasterImage {
  if (img.channels === 4) return img;
  const out = new Uint8Array(img.width * img.height * 4);
  for (let i = 0, j = 0; i < img.data.byteLength; i += 3, j += 4) {
    out[j] = img.data[i]!;
    out[j + 1] = img.data[i + 1]!;
    out[j + 2] = img.data[i + 2]!;
    out[j + 3] = 255;
  }
  return { width: img.width, height: img.height, channels: 4, data: out };
}

/** 取一个像素 [r, g, b, a]（RGB 图 alpha 为 255）；越界抛 RangeError */
export function samplePixel(img: RasterImage, x: number, y: number): [number, number, number, number] {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) throw new RangeError(`pixel ${x},${y} is outside ${img.width}x${img.height}`);
  const i = (y * img.width + x) * img.channels;
  return img.channels === 4 ? [img.data[i]!, img.data[i + 1]!, img.data[i + 2]!, img.data[i + 3]!] : [img.data[i]!, img.data[i + 1]!, img.data[i + 2]!, 255];
}

/** 在 RGBA 画布上填一个矩形（超出画布的部分裁掉） */
export function fillRect(dst: RasterImage, x: number, y: number, width: number, height: number, color: Rgba): void {
  if (dst.channels !== 4) throw new RangeError('fillRect needs an RGBA canvas');
  const x0 = Math.max(0, Math.trunc(x));
  const y0 = Math.max(0, Math.trunc(y));
  const x1 = Math.min(dst.width, Math.trunc(x + width));
  const y1 = Math.min(dst.height, Math.trunc(y + height));
  for (let yy = y0; yy < y1; yy++) {
    let i = (yy * dst.width + x0) * 4;
    for (let xx = x0; xx < x1; xx++, i += 4) {
      dst.data[i] = color[0];
      dst.data[i + 1] = color[1];
      dst.data[i + 2] = color[2];
      dst.data[i + 3] = color[3];
    }
  }
}

/** 半透明地盖一个矩形（source-over 合成，画布保持不透明）：标签底这类「压在图上还能看见图」的场合用 */
export function fillRectBlended(dst: RasterImage, x: number, y: number, width: number, height: number, color: Rgba): void {
  if (dst.channels !== 4) throw new RangeError('fillRectBlended needs an RGBA canvas');
  const a = color[3] / 255;
  const inv = 1 - a;
  const x0 = Math.max(0, Math.trunc(x));
  const y0 = Math.max(0, Math.trunc(y));
  const x1 = Math.min(dst.width, Math.trunc(x + width));
  const y1 = Math.min(dst.height, Math.trunc(y + height));
  for (let yy = y0; yy < y1; yy++) {
    let i = (yy * dst.width + x0) * 4;
    for (let xx = x0; xx < x1; xx++, i += 4) {
      dst.data[i] = Math.round(color[0] * a + dst.data[i]! * inv);
      dst.data[i + 1] = Math.round(color[1] * a + dst.data[i + 1]! * inv);
      dst.data[i + 2] = Math.round(color[2] * a + dst.data[i + 2]! * inv);
      dst.data[i + 3] = 255;
    }
  }
}

/** 把 src 画到 RGBA 画布的 (dx, dy)：RGB 直接拷贝，RGBA 按 source-over 合成（画布保持不透明） */
export function blit(dst: RasterImage, src: RasterImage, dx: number, dy: number): void {
  if (dst.channels !== 4) throw new RangeError('blit needs an RGBA canvas');
  const x0 = Math.max(0, Math.trunc(dx));
  const y0 = Math.max(0, Math.trunc(dy));
  const x1 = Math.min(dst.width, Math.trunc(dx) + src.width);
  const y1 = Math.min(dst.height, Math.trunc(dy) + src.height);
  for (let yy = y0; yy < y1; yy++) {
    const sy = yy - Math.trunc(dy);
    for (let xx = x0; xx < x1; xx++) {
      const sx = xx - Math.trunc(dx);
      const si = (sy * src.width + sx) * src.channels;
      const di = (yy * dst.width + xx) * 4;
      if (src.channels === 3) {
        dst.data[di] = src.data[si]!;
        dst.data[di + 1] = src.data[si + 1]!;
        dst.data[di + 2] = src.data[si + 2]!;
        continue;
      }
      const a = src.data[si + 3]! / 255;
      const inv = 1 - a;
      dst.data[di] = Math.round(src.data[si]! * a + dst.data[di]! * inv);
      dst.data[di + 1] = Math.round(src.data[si + 1]! * a + dst.data[di + 1]! * inv);
      dst.data[di + 2] = Math.round(src.data[si + 2]! * a + dst.data[di + 2]! * inv);
    }
  }
}

/** 整数矩形裁剪（像素原样拷贝）；矩形必须完全落在图内 */
export function cropImage(img: RasterImage, x: number, y: number, width: number, height: number): RasterImage {
  if (![x, y, width, height].every(Number.isInteger) || width <= 0 || height <= 0) {
    throw new RangeError(`crop rectangle must be positive integers, got ${x},${y} ${width}x${height}`);
  }
  if (x < 0 || y < 0 || x + width > img.width || y + height > img.height) {
    throw new RangeError(`crop rectangle ${x},${y} ${width}x${height} lies outside ${img.width}x${img.height}`);
  }
  const out = new Uint8Array(width * height * img.channels);
  const rowBytes = width * img.channels;
  for (let yy = 0; yy < height; yy++) {
    const src = ((y + yy) * img.width + x) * img.channels;
    out.set(img.data.subarray(src, src + rowBytes), yy * rowBytes);
  }
  return { width, height, channels: img.channels, data: out };
}

/** 最近邻整数放大（2× / 3×）：每个源像素精确复制成 factor × factor 块，不插值、不模糊——局部放大必须无损 */
export function upscaleNearest(img: RasterImage, factor: number): RasterImage {
  if (!Number.isInteger(factor) || factor < 1) throw new RangeError(`upscale factor must be a positive integer, got ${String(factor)}`);
  if (factor === 1) return img;
  const width = img.width * factor;
  const height = img.height * factor;
  if (width * height > MAX_RASTER_PIXELS) throw new RangeError(`upscaled ${width}x${height} exceeds ${MAX_RASTER_PIXELS} pixels`);
  const c = img.channels;
  const out = new Uint8Array(width * height * c);
  const rowBytes = img.width * factor * c;
  for (let sy = 0; sy < img.height; sy++) {
    const src = sy * img.width * c;
    let di = sy * factor * width * c;
    for (let sx = 0; sx < img.width; sx++) {
      const px = img.data.subarray(src + sx * c, src + sx * c + c);
      for (let f = 0; f < factor; f++, di += c) out.set(px, di);
    }
    // 同一行复制 factor 次
    for (let f = 1; f < factor; f++) out.copyWithin(sy * factor * width * c + f * rowBytes, sy * factor * width * c, sy * factor * width * c + rowBytes);
  }
  return { width, height, channels: img.channels, data: out };
}

/**
 * 面积平均缩小（联系表缩略图）。目标必须不大于源尺寸；每个目标像素取它覆盖的整数源矩形的平均，
 * 比最近邻缩小保得住细线条（1 像素的手臂在 5 倍缩小时不会被丢掉）。只是派生缩略图，原图不动。
 */
export function downscaleArea(img: RasterImage, targetWidth: number, targetHeight: number): RasterImage {
  if (![targetWidth, targetHeight].every((n) => Number.isInteger(n) && n > 0)) throw new RangeError('target size must be positive integers');
  if (targetWidth > img.width || targetHeight > img.height) throw new RangeError(`cannot area-downscale ${img.width}x${img.height} up to ${targetWidth}x${targetHeight}`);
  if (targetWidth === img.width && targetHeight === img.height) return img;
  const c = img.channels;
  // 每行沿 x 的前缀和：boxSum = Σ_rows (pre[row][x1] - pre[row][x0])，比逐像素累加快，内存只有一张图的 4 倍（Uint32 不会溢出：≤ 255 × width）
  const pre = new Uint32Array(img.height * (img.width + 1) * c);
  for (let y = 0; y < img.height; y++) {
    const row = y * (img.width + 1) * c;
    let i = row + c;
    for (let x = 0; x < img.width; x++, i += c) {
      const src = (y * img.width + x) * c;
      for (let k = 0; k < c; k++) pre[i + k] = pre[i + k - c]! + img.data[src + k]!;
    }
  }
  const out = new Uint8Array(targetWidth * targetHeight * c);
  for (let ty = 0; ty < targetHeight; ty++) {
    const y0 = Math.floor((ty * img.height) / targetHeight);
    const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * img.height) / targetHeight));
    for (let tx = 0; tx < targetWidth; tx++) {
      const x0 = Math.floor((tx * img.width) / targetWidth);
      const x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * img.width) / targetWidth));
      const di = (ty * targetWidth + tx) * c;
      const area = (x1 - x0) * (y1 - y0);
      for (let k = 0; k < c; k++) {
        let sum = 0;
        for (let y = y0; y < y1; y++) {
          const row = y * (img.width + 1) * c;
          sum += pre[row + x1 * c + k]! - pre[row + x0 * c + k]!;
        }
        out[di + k] = Math.round(sum / area);
      }
    }
  }
  return { width: targetWidth, height: targetHeight, channels: img.channels, data: out };
}
