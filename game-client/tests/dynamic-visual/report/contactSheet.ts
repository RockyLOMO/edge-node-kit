/**
 * 60 号 §7 的全身联系表：每页 8 或 16 帧、正常比例缩略图、全部帧按顺序可定位。
 *
 * - 分页：帧数多于每页容量时写成 contact-sheet-1.png、contact-sheet-2.png…（只有一页 = contact-sheet.png），
 *   每页左上角写页码和帧区间，缩略图本身也用内嵌点阵字体写上「#帧号 / 毫秒」——离开 HTML 单看 PNG 也能定位到帧；
 * - 缩略图按面积平均缩小（保得住细线条），原图不动、不替代；每格的位置（tiles）交给 HTML 叠点击区；
 * - 失败帧（断言失败 / 审阅缺陷帧）红框，掉帧 / 重复帧琥珀框，关键帧（事件 / state.keyFrames）左上角蓝色小条；
 * - 解不开的帧（文件缺失、不是受支持的 PNG）画成斜纹占位格并在结果里标 ok=false 和原因，不丢格、不跳号。
 */
import { blit, createImage, decodePng, downscaleArea, encodePng, fillRect, fillRectBlended, toRGBA, type RasterImage, type Rgba } from './png.js';

export interface ContactSheetFrameInput {
  readonly frame: number;
  readonly tMs: number;
  /** 帧的 PNG 字节，或者按需读取它的函数（长录像上千帧时不把所有字节同时留在内存里） */
  readonly png: Uint8Array | (() => Uint8Array);
  /** 断言失败帧或审阅记录的缺陷帧 */
  readonly failed?: boolean;
  /** 连续采样的掉帧 / 重复帧 */
  readonly timingAnomaly?: boolean;
  /** 关键帧：带事件、state.keyFrames 列出的帧 */
  readonly key?: boolean;
}

export interface ContactSheetTile {
  readonly frame: number;
  readonly tMs: number;
  /** 这一格在整页 PNG 里的像素位置 */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly ok: boolean;
  readonly error?: string;
  readonly failed: boolean;
  readonly timingAnomaly: boolean;
  readonly key: boolean;
}

export interface ContactSheetPage {
  /** 从 1 开始 */
  readonly page: number;
  readonly pages: number;
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly tiles: readonly ContactSheetTile[];
  readonly frameFrom: number;
  readonly frameTo: number;
}

export interface ContactSheets {
  readonly pages: readonly ContactSheetPage[];
  readonly perPage: 8 | 16;
  readonly columns: number;
  readonly rows: number;
  readonly thumbWidth: number;
  readonly thumbHeight: number;
  readonly decoded: number;
  readonly failed: number;
}

export interface ContactSheetOptions {
  /** 每页帧数：16（4×4）或 8（4×2），默认 16 */
  readonly perPage?: 8 | 16;
  /** 缩略图宽度（像素），默认 240；高度按第一帧的比例 */
  readonly thumbWidth?: number;
  /** 写在每页左上角的说明（ASCII，点阵字体只有大写字母、数字和少量符号） */
  readonly title?: string;
  /** 解码器（默认 decodePng），测试可替换 */
  readonly decode?: (png: Uint8Array) => RasterImage;
}

export const CONTACT_SHEET_PER_PAGE = [8, 16] as const;

const PAD = 12;
const GAP = 8;
const HEADER_HEIGHT = 30;
const BORDER = 2;
const FAILED_BORDER = 4;
const LABEL_SCALE = 2;
const TITLE_SCALE = 2;
const BACKGROUND: Rgba = [32, 34, 45, 255];
const CELL_EMPTY: Rgba = [46, 49, 62, 255];
const FRAME_BORDER: Rgba = [148, 163, 184, 255];
const FAILED_COLOR: Rgba = [220, 38, 38, 255];
const ANOMALY_COLOR: Rgba = [245, 158, 11, 255];
const KEY_COLOR: Rgba = [59, 130, 246, 255];
const LABEL_BG: Rgba = [0, 0, 0, 170];
const TEXT_WHITE: Rgba = [255, 255, 255, 255];
const TEXT_GREY: Rgba = [160, 166, 180, 255];
const PLACEHOLDER_HATCH: Rgba = [90, 94, 110, 255];

/** 只有一页时叫 contact-sheet.png；多页时从 1 开始编号，每页都能被单独引用 */
export function contactSheetFileName(page: number, pages: number): string {
  return pages <= 1 ? 'contact-sheet.png' : `contact-sheet-${page}.png`;
}

// ---------------------------------------------------------------------------
// 5×7 点阵字体：只需要在派生图上写帧号、毫秒、页码和大写 ASCII 说明
// ---------------------------------------------------------------------------

const GLYPH_ROWS: Readonly<Record<string, string>> = {
  A: '.###. #...# #...# ##### #...# #...# #...#',
  B: '####. #...# #...# ####. #...# #...# ####.',
  C: '.###. #...# #.... #.... #.... #...# .###.',
  D: '###.. #..#. #...# #...# #...# #..#. ###..',
  E: '##### #.... #.... ####. #.... #.... #####',
  F: '##### #.... #.... ####. #.... #.... #....',
  G: '.###. #...# #.... #.### #...# #...# .####',
  H: '#...# #...# #...# ##### #...# #...# #...#',
  I: '.###. ..#.. ..#.. ..#.. ..#.. ..#.. .###.',
  J: '..### ...#. ...#. ...#. ...#. #..#. .##..',
  K: '#...# #..#. #.#.. ##... #.#.. #..#. #...#',
  L: '#.... #.... #.... #.... #.... #.... #####',
  M: '#...# ##.## #.#.# #.#.# #...# #...# #...#',
  N: '#...# ##..# #.#.# #..## #...# #...# #...#',
  O: '.###. #...# #...# #...# #...# #...# .###.',
  P: '####. #...# #...# ####. #.... #.... #....',
  Q: '.###. #...# #...# #...# #.#.# #..#. .##.#',
  R: '####. #...# #...# ####. #.#.. #..#. #...#',
  S: '.#### #.... #.... .###. ....# ....# ####.',
  T: '##### ..#.. ..#.. ..#.. ..#.. ..#.. ..#..',
  U: '#...# #...# #...# #...# #...# #...# .###.',
  V: '#...# #...# #...# #...# #...# .#.#. ..#..',
  W: '#...# #...# #...# #.#.# #.#.# ##.## #...#',
  X: '#...# #...# .#.#. ..#.. .#.#. #...# #...#',
  Y: '#...# #...# .#.#. ..#.. ..#.. ..#.. ..#..',
  Z: '##### ....# ...#. ..#.. .#... #.... #####',
  '0': '.###. #...# #..## #.#.# ##..# #...# .###.',
  '1': '..#.. .##.. ..#.. ..#.. ..#.. ..#.. .###.',
  '2': '.###. #...# ....# ...#. ..#.. .#... #####',
  '3': '##### ...#. ..#.. ...#. ....# #...# .###.',
  '4': '...#. ..##. .#.#. #..#. ##### ...#. ...#.',
  '5': '##### #.... ####. ....# ....# #...# .###.',
  '6': '..##. .#... #.... ####. #...# #...# .###.',
  '7': '##### ....# ...#. ..#.. .#... .#... .#...',
  '8': '.###. #...# #...# .###. #...# #...# .###.',
  '9': '.###. #...# #...# .#### ....# ...#. .##..',
  '#': '.#.#. .#.#. ##### .#.#. ##### .#.#. .#.#.',
  '.': '..... ..... ..... ..... ..... .##.. .##..',
  ',': '..... ..... ..... ..... .##.. ..#.. .#...',
  ':': '..... .##.. .##.. ..... .##.. .##.. .....',
  '-': '..... ..... ..... ##### ..... ..... .....',
  '/': '....# ....# ...#. ..#.. .#... #.... #....',
  '+': '..... ..#.. ..#.. ##### ..#.. ..#.. .....',
  '(': '...#. ..#.. .#... .#... .#... ..#.. ...#.',
  ')': '.#... ..#.. ...#. ...#. ...#. ..#.. .#...',
  '%': '##..# ##..# ...#. ..#.. .#... #..## #..##',
  '_': '..... ..... ..... ..... ..... ..... #####',
  '=': '..... ..... ##### ..... ##### ..... .....',
  '!': '..#.. ..#.. ..#.. ..#.. ..#.. ..... ..#..',
  '?': '.###. #...# ....# ...#. ..#.. ..... ..#..',
  ' ': '..... ..... ..... ..... ..... ..... .....',
};

const GLYPH_CACHE = new Map<string, Uint8Array[]>();
const UNKNOWN_GLYPH = '?';

function glyphOf(ch: string): Uint8Array[] {
  const key = GLYPH_ROWS[ch] ? ch : UNKNOWN_GLYPH;
  let glyph = GLYPH_CACHE.get(key);
  if (!glyph) {
    glyph = GLYPH_ROWS[key]!.split(' ').map((row) => Uint8Array.from(row, (c) => (c === '#' ? 1 : 0)));
    GLYPH_CACHE.set(key, glyph);
  }
  return glyph;
}

export const GLYPH_WIDTH = 5;
export const GLYPH_HEIGHT = 7;
/** 字宽 + 1 列间距，乘以 scale 就是步进 */
export const GLYPH_ADVANCE = GLYPH_WIDTH + 1;

export function textWidth(text: string, scale: number): number {
  return text.length === 0 ? 0 : (text.length * GLYPH_ADVANCE - 1) * scale;
}

export function textHeight(scale: number): number {
  return GLYPH_HEIGHT * scale;
}

/** 在 RGBA 画布上写一行点阵文字（小写转大写，不认识的字符画成 ?）；返回占用宽度 */
export function drawText(img: RasterImage, text: string, x: number, y: number, scale: number, color: Rgba): number {
  let cx = Math.trunc(x);
  const cy = Math.trunc(y);
  for (const ch of text.toUpperCase()) {
    const glyph = glyphOf(ch);
    for (let row = 0; row < GLYPH_HEIGHT; row++) {
      const bits = glyph[row]!;
      for (let col = 0; col < GLYPH_WIDTH; col++) {
        if (bits[col]) fillRect(img, cx + col * scale, cy + row * scale, scale, scale, color);
      }
    }
    cx += GLYPH_ADVANCE * scale;
  }
  return text.length === 0 ? 0 : (text.length * GLYPH_ADVANCE - 1) * scale;
}

/** 把毫秒写成短的 ASCII：整数毫秒 "250MS"，不足 1 秒的保持整数，够大的写 "1.25S" */
export function formatMs(ms: number): string {
  if (!Number.isFinite(ms)) return '?MS';
  if (ms < 1000) return `${Math.round(ms)}MS`;
  return `${(ms / 1000).toFixed(2).replace(/\.?0+$/, '')}S`;
}

// ---------------------------------------------------------------------------
// 布局与合成
// ---------------------------------------------------------------------------

function decodeSafely(decode: (png: Uint8Array) => RasterImage, load: () => Uint8Array, frame: number): { img?: RasterImage; error?: string } {
  try {
    return { img: decode(load()) };
  } catch (err) {
    return { error: `frame ${frame}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** 缩到宽 targetWidth 以内（不放大），保持比例；返回尺寸和缩放后的图 */
function fitThumb(img: RasterImage, targetWidth: number, targetHeight: number): RasterImage {
  const ratio = Math.min(1, targetWidth / img.width, targetHeight / img.height);
  const w = Math.max(1, Math.round(img.width * ratio));
  const h = Math.max(1, Math.round(img.height * ratio));
  return w === img.width && h === img.height ? img : downscaleArea(img, w, h);
}

/** 斜纹占位格：一眼看出这一格没有图，不是空白帧 */
function hatch(img: RasterImage, x: number, y: number, w: number, h: number): void {
  fillRect(img, x, y, w, h, PLACEHOLDER_HATCH);
  for (let yy = 0; yy < h; yy++) {
    for (let k = -h; k < w; k += 12) {
      const px = x + k + yy;
      if (px >= x && px < x + w) fillRect(img, px, y + yy, 4, 1, CELL_EMPTY);
    }
  }
}

export function buildContactSheets(frames: readonly ContactSheetFrameInput[], opts: ContactSheetOptions = {}): ContactSheets {
  const perPage = opts.perPage ?? 16;
  if (perPage !== 8 && perPage !== 16) throw new RangeError(`perPage must be 8 or 16, got ${String(opts.perPage)}`);
  const columns = 4;
  const rows = perPage === 16 ? 4 : 2;
  const thumbWidth = opts.thumbWidth ?? 240;
  if (!Number.isInteger(thumbWidth) || thumbWidth < 32 || thumbWidth > 1920) throw new RangeError(`thumbWidth must be 32..1920, got ${String(opts.thumbWidth)}`);
  const decode = opts.decode ?? decodePng;
  const title = (opts.title ?? '').toUpperCase();
  const loadOf = (f: ContactSheetFrameInput): (() => Uint8Array) => (typeof f.png === 'function' ? f.png : () => f.png as Uint8Array);

  const pages: ContactSheetPage[] = [];
  let decoded = 0;
  let failed = 0;
  const totalPages = Math.ceil(frames.length / perPage);
  let thumbHeight = Math.round(thumbWidth * 0.7);
  // 缩略图高度按第一张解得开的帧定；所有格同尺寸，比例不同的帧居中放
  for (const f of frames) {
    const first = decodeSafely(decode, loadOf(f), f.frame);
    if (first.img) {
      thumbHeight = Math.max(1, Math.round((thumbWidth * first.img.height) / first.img.width));
      break;
    }
  }
  const cellWidth = thumbWidth + 2 * BORDER;
  const cellHeight = thumbHeight + 2 * BORDER;
  const labelBoxWidth = Math.max(textWidth(`#${String(Math.max(0, ...frames.map((f) => f.frame)))}`, LABEL_SCALE), textWidth('8888MS', LABEL_SCALE)) + 12;
  const labelBoxHeight = textHeight(LABEL_SCALE) * 2 + 10;

  for (let page = 1; page <= totalPages; page++) {
    const slice = frames.slice((page - 1) * perPage, page * perPage);
    const width = PAD * 2 + columns * cellWidth + (columns - 1) * GAP;
    const height = HEADER_HEIGHT + PAD + rows * cellHeight + (rows - 1) * GAP + PAD;
    const canvas = createImage(width, height, BACKGROUND);
    const titleText = `${title ? `${title}  ` : ''}SHEET ${page}/${totalPages}  FRAMES ${slice[0]!.frame}-${slice[slice.length - 1]!.frame} OF ${frames.length}`;
    drawText(canvas, titleText, PAD, 8, TITLE_SCALE, TEXT_GREY);
    const tiles: ContactSheetTile[] = [];
    slice.forEach((f, i) => {
      const col = i % columns;
      const row = Math.floor(i / columns);
      const x = PAD + col * (cellWidth + GAP);
      const y = HEADER_HEIGHT + PAD + row * (cellHeight + GAP);
      const frameColor = f.failed ? FAILED_COLOR : f.timingAnomaly ? ANOMALY_COLOR : FRAME_BORDER;
      const border = f.failed ? FAILED_BORDER : BORDER;
      fillRect(canvas, x, y, cellWidth, cellHeight, frameColor);
      const inner = { x: x + border, y: y + border, w: cellWidth - 2 * border, h: cellHeight - 2 * border };
      fillRect(canvas, inner.x, inner.y, inner.w, inner.h, CELL_EMPTY);
      const decodedFrame = decodeSafely(decode, loadOf(f), f.frame);
      let ok = true;
      let error: string | undefined;
      if (!decodedFrame.img) {
        ok = false;
        error = decodedFrame.error;
        failed += 1;
        hatch(canvas, inner.x, inner.y, inner.w, inner.h);
        drawText(canvas, 'FRAME MISSING', inner.x + 8, inner.y + Math.floor(inner.h / 2) - 7, LABEL_SCALE, TEXT_WHITE);
      } else {
        decoded += 1;
        const thumb = toRGBA(fitThumb(decodedFrame.img, inner.w, inner.h));
        const dx = inner.x + Math.floor((inner.w - thumb.width) / 2);
        const dy = inner.y + Math.floor((inner.h - thumb.height) / 2);
        blit(canvas, thumb, dx, dy);
      }
      // 帧号 / 毫秒标签：半透明黑底（压在缩略图上，图仍可见）白字，永远在左上角
      const labelX = inner.x + 4;
      const labelY = inner.y + 4;
      fillRectBlended(canvas, labelX, labelY, Math.min(labelBoxWidth, inner.w - 8), labelBoxHeight, LABEL_BG);
      drawText(canvas, `#${f.frame}`, labelX + 6, labelY + 5, LABEL_SCALE, TEXT_WHITE);
      drawText(canvas, formatMs(f.tMs), labelX + 6, labelY + 5 + textHeight(LABEL_SCALE) + 2, LABEL_SCALE, TEXT_WHITE);
      if (f.key) fillRect(canvas, inner.x + inner.w - 18, inner.y + 4, 14, 6, KEY_COLOR);
      tiles.push({
        frame: f.frame,
        tMs: f.tMs,
        x,
        y,
        width: cellWidth,
        height: cellHeight,
        ok,
        ...(error ? { error } : {}),
        failed: f.failed === true,
        timingAnomaly: f.timingAnomaly === true,
        key: f.key === true,
      });
    });
    pages.push({
      page,
      pages: totalPages,
      png: encodePng(canvas, { level: 6 }),
      width,
      height,
      tiles,
      frameFrom: slice[0]!.frame,
      frameTo: slice[slice.length - 1]!.frame,
    });
  }
  return { pages, perPage, columns, rows, thumbWidth, thumbHeight, decoded, failed };
}
