/**
 * 76 号 §1.2.2 / §3.1.5：通用可读 SVG → Pixi Texture 栅格化与有界显存缓存（SvgTextureBank）。
 *
 * - `src/renderers/` 纯函数 SVG 仍是唯一美术源；本模块按显式 viewBox 与逻辑尺寸把 SVG 字符串以 2× DPR
 *   经 `<img>` + `img.decode()` 画进显式像素 `<canvas>`，再以 `resolution: 2` 建 `ImageSource` / `Texture`；
 * - `ImageSource.resource` 保留 `<canvas>` 且 `autoGarbageCollect = false`：WebGL context 恢复时 Pixi 自动从 canvas 重传纹理；
 * - 全局显存预算（默认 ≤ 96MB），按字节 LRU 只淘汰 `refs <= 0` 的条目；并发 `acquire` 同一 key 共享同一个 pending Promise；
 * - `dispose` / `clear` 用 generation 防止异步晚到的纹理泄漏进已销毁场景。
 */

export interface SvgRasterSpec {
  /** 内部 SVG 片段（不带外层 <svg>，或自带完整 <svg> 时由 rasterize 内部拆出 inner 与 defs） */
  readonly innerSvg: string;
  readonly viewBox: string;
  readonly logicalWidth: number;
  readonly logicalHeight: number;
  readonly resolution?: number;
  /** 注入到片段前的共享 <defs> 字符串（如小镇 <use> 符号定义） */
  readonly sharedDefs?: string;
}

export interface SvgTextureBankStats {
  readonly entries: number;
  readonly pending: number;
  readonly bytes: number;
  readonly maxBytes: number;
  readonly refs: number;
  readonly hits: number;
  readonly misses: number;
  readonly rasterized: number;
  readonly evicted: number;
  readonly failures: number;
  readonly lastError: string | null;
}

interface BankEntry {
  readonly key: string;
  readonly texture: import('pixi.js').Texture;
  readonly bytes: number;
  refs: number;
  lastUsed: number;
}

export const DEFAULT_SVG_CACHE_MAX_BYTES = 96 * 1024 * 1024;
const MAX_RASTER_EDGE_PX = 2048;

let tickCounter = 1;

export function wrapRasterSvg(spec: SvgRasterSpec, pixelW: number, pixelH: number): string {
  const cleanInner = spec.innerSvg.replace(/^\s*<svg\b[^>]*>/i, '').replace(/<\/svg>\s*$/i, '');
  const defs = spec.sharedDefs ? `<defs>${stripDefsTags(spec.sharedDefs)}</defs>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${pixelW}" height="${pixelH}" viewBox="${spec.viewBox}" preserveAspectRatio="none">${defs}${cleanInner}</svg>`;
}

function stripDefsTags(svg: string): string {
  return svg.replace(/<\/?defs\b[^>]*>/gi, '');
}

export function computeEffectiveResolution(logicalW: number, logicalH: number, requested = 2): number {
  const longest = Math.max(logicalW, logicalH, 1);
  return Math.max(0.5, Math.min(requested, MAX_RASTER_EDGE_PX / longest));
}

/** 纯函数：SVG 片段按 viewBox 栅格化为 2× ImageSource Texture（显式整数像素 canvas + img.decode） */
export async function rasterizeSvgSpecToTexture(spec: SvgRasterSpec, label = 'svg-bank-tex'): Promise<import('pixi.js').Texture> {
  const { ImageSource, Texture } = await import('pixi.js');
  const logicalW = Math.max(1, spec.logicalWidth);
  const logicalH = Math.max(1, spec.logicalHeight);
  const res = computeEffectiveResolution(logicalW, logicalH, spec.resolution ?? 2);
  const pixelW = Math.max(1, Math.round(logicalW * res));
  const pixelH = Math.max(1, Math.round(logicalH * res));
  const svgText = wrapRasterSvg(spec, pixelW, pixelH);
  const canvas = await rasterizeSvgTextToCanvas(svgText, pixelW, pixelH);
  const source = new ImageSource({ resource: canvas, resolution: pixelW / logicalW });
  source.scaleMode = 'linear';
  source.autoGarbageCollect = false;
  return new Texture({ source, label });
}

/**
 * 76 号：全局 SVG 光栅化平滑流水线（防拖镜尖峰）。
 * - 阶段 1（网络/解析/decode，非阻塞主线程绘制）：最多 4 个 <img> 并发加载解码；
 * - 阶段 2（同步 <canvas>.drawImage，Chromium 会在此刻真正光栅化 SVG 矢量图，单张大地砖可达 20–70ms）：
 *   收进统一 FIFO 队列，由 rAF 驱动的泵按「每帧最多 7ms」时间片预算逐张执行，超预算顺延到下一帧，
 *   绝不把十几张 <img> 的 drawImage 堆在同一个宏任务里堵死主线程（WebKit / 低端机同样安全）。
 */
const MAX_PARALLEL_DECODES = 4;
const DRAW_BUDGET_MS_PER_FRAME = 7;
let activeDecodes = 0;
const decodeWaiters: Array<() => void> = [];
const drawJobs: Array<() => void> = [];
let drawPumpScheduled = false;

function acquireDecodeSlot(): Promise<void> {
  if (activeDecodes < MAX_PARALLEL_DECODES) {
    activeDecodes += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => decodeWaiters.push(resolve));
}

function releaseDecodeSlot(): void {
  const next = decodeWaiters.shift();
  if (next) next();
  else activeDecodes = Math.max(0, activeDecodes - 1);
}

function scheduleDrawPump(): void {
  if (drawPumpScheduled || drawJobs.length === 0) return;
  drawPumpScheduled = true;
  const run = () => {
    drawPumpScheduled = false;
    const t0 = performance.now();
    let ran = 0;
    while (drawJobs.length > 0) {
      const job = drawJobs.shift()!;
      ran += 1;
      try { job(); } catch { /* 单个 job 内部自行 reject */ }
      if (performance.now() - t0 >= DRAW_BUDGET_MS_PER_FRAME) break;
    }
    if (ran > 0 || drawJobs.length > 0) scheduleDrawPump();
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
  else setTimeout(run, 16);
}

function enqueueDrawJob<T>(job: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    drawJobs.push(() => {
      try { resolve(job()); } catch (err) { reject(err); }
    });
    scheduleDrawPump();
  });
}

export async function rasterizeSvgTextToCanvas(svgText: string, pixelW: number, pixelH: number): Promise<HTMLCanvasElement> {
  const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.width = pixelW;
  img.height = pixelH;
  await acquireDecodeSlot();
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err instanceof Error ? err : new Error(String(err)));
        else resolve();
      };
      const timer = setTimeout(() => finish(new Error('SVG decode timeout')), 12000);
      img.onload = () => finish();
      img.onerror = (e) => finish(e);
      img.src = url;
      const decode = img.decode?.bind(img);
      if (decode) decode().then(() => finish(), () => { /* 回退 onload */ });
    });
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  } finally {
    releaseDecodeSlot();
  }
  // drawImage 留到 rAF 时间片泵中执行；Blob URL 保持有效直到真正 drawImage 完成（WebKit 安全）
  return enqueueDrawJob(() => {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = pixelW;
      canvas.height = pixelH;
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.drawImage(img, 0, 0, pixelW, pixelH);
      return canvas;
    } finally {
      URL.revokeObjectURL(url);
    }
  });
}

/** 简单稳定字符串 hash（用于内容寻址缓存 key，避免长 SVG 原文作 Map key 占内存） */
export function hashSvgKey(text: string): string {
  let h1 = 2166136261 >>> 0;
  let h2 = 5381 >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = ((h2 << 5) + h2) ^ c;
    h2 >>>= 0;
  }
  return `${h1.toString(36)}${h2.toString(36)}:${text.length}`;
}

export class SvgTextureBank {
  private readonly entries = new Map<string, BankEntry>();
  private readonly pending = new Map<string, Promise<import('pixi.js').Texture | null>>();
  private bytes = 0;
  private generation = 0;
  private hits = 0;
  private misses = 0;
  private rasterized = 0;
  private evicted = 0;
  private failures = 0;
  private lastError: string | null = null;
  readonly maxBytes: number;
  private disposed = false;

  constructor(maxBytes = DEFAULT_SVG_CACHE_MAX_BYTES) {
    this.maxBytes = maxBytes;
  }

  /** 同步保留引用：同一 key 并发 acquire 共享同一个光栅化 Promise；生成器返回 null 表示当前帧不可栅格化 */
  acquire(key: string, specFactory: () => SvgRasterSpec | null): Promise<import('pixi.js').Texture | null> {
    if (this.disposed) return Promise.resolve(null);
    const existing = this.entries.get(key);
    if (existing) {
      existing.refs += 1;
      existing.lastUsed = tickCounter++;
      this.hits += 1;
      return Promise.resolve(existing.texture);
    }
    const inflight = this.pending.get(key);
    if (inflight) {
      // 复用进行中请求时同样占用一次引用计数
      this.misses += 1;
      return inflight.then((tex) => {
        if (!tex || this.disposed) return null;
        const rec = this.entries.get(key);
        if (rec && rec.texture === tex) {
          rec.refs += 1;
          rec.lastUsed = tickCounter++;
        }
        return tex;
      });
    }

    const spec = specFactory();
    if (!spec || !(spec.logicalWidth > 0) || !(spec.logicalHeight > 0)) return Promise.resolve(null);
    this.misses += 1;
    const gen = this.generation;

    const task = rasterizeSvgSpecToTexture(spec, `svg-bank:${key.slice(0, 40)}`)
      .then((tex) => {
        if (this.disposed || gen !== this.generation) {
          tex.source.destroy();
          tex.destroy(false);
          return null;
        }
        const w = tex.source.width;
        const h = tex.source.height;
        const bytes = Math.max(4, Math.round(w * h * 4));
        const old = this.entries.get(key);
        if (old) {
          // 并发完成兜底：复用已存在条目，销毁重复纹理
          tex.source.destroy();
          tex.destroy(false);
          old.refs += 1;
          old.lastUsed = tickCounter++;
          return old.texture;
        }
        const entry: BankEntry = { key, texture: tex, bytes, refs: 1, lastUsed: tickCounter++ };
        this.entries.set(key, entry);
        this.bytes += bytes;
        this.rasterized += 1;
        this.enforceBudget();
        return tex;
      })
      .catch((err: unknown) => {
        this.failures += 1;
        this.lastError = `${key.slice(0, 36)}: ${err instanceof Error ? err.message : String(err)} | svgHead=${svgHeadSnippet(spec)}`;
        return null;
      })
      .finally(() => {
        this.pending.delete(key);
      });

    this.pending.set(key, task);
    return task;
  }

  /** 只读查询已在缓存里的纹理（命中会增加 LRU 新鲜度，不增加 refs） */
  peek(key: string): import('pixi.js').Texture | null {
    const rec = this.entries.get(key);
    if (!rec) return null;
    rec.lastUsed = tickCounter++;
    this.hits += 1;
    return rec.texture;
  }

  release(key: string): void {
    const rec = this.entries.get(key);
    if (!rec) return;
    rec.refs = Math.max(0, rec.refs - 1);
    if (rec.refs === 0) this.enforceBudget();
  }

  private enforceBudget(): void {
    if (this.bytes <= this.maxBytes) return;
    const candidates = [...this.entries.values()].filter((e) => e.refs <= 0).sort((a, b) => a.lastUsed - b.lastUsed);
    for (const e of candidates) {
      if (this.bytes <= this.maxBytes) break;
      this.destroyEntry(e.key, e);
    }
  }

  /** 显式按前缀释放（场景内局部视觉 key 失效时使用） */
  evictPrefix(prefix: string): void {
    for (const [key, rec] of [...this.entries]) {
      if (key.startsWith(prefix)) this.destroyEntry(key, rec);
    }
  }

  private destroyEntry(key: string, rec: BankEntry): void {
    if (this.entries.get(key) !== rec) return;
    this.entries.delete(key);
    this.bytes = Math.max(0, this.bytes - rec.bytes);
    this.evicted += 1;
    rec.texture.source.destroy();
    rec.texture.destroy(false);
  }

  clear(): void {
    this.generation += 1;
    for (const [key, rec] of [...this.entries]) this.destroyEntry(key, rec);
    this.entries.clear();
    this.bytes = 0;
  }

  stats(): SvgTextureBankStats {
    let refs = 0;
    for (const e of this.entries.values()) refs += e.refs;
    return {
      entries: this.entries.size,
      pending: this.pending.size,
      bytes: this.bytes,
      maxBytes: this.maxBytes,
      refs,
      hits: this.hits,
      misses: this.misses,
      rasterized: this.rasterized,
      evicted: this.evicted,
      failures: this.failures,
      lastError: this.lastError,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clear();
  }
}

function svgHeadSnippet(spec: SvgRasterSpec): string {
  return spec.innerSvg.slice(0, 160).replace(/\s+/g, ' ');
}
