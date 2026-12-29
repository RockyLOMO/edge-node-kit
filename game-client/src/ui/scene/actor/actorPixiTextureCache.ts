/**
 * Pixi 2.5D 阶段一：SVG 部件运行时纹理缓存（有界 LRU + 引用计数 + 并发去重）。
 *
 * WebKit / iPad Safari 防坑契约（用户锁定细节 #2）：
 * - 输入 SVG 必须带显式整数像素 `width="640" height="800"` 与 `viewBox="0 0 320 400"`（由 `wrapRigPartSvg` 保证）；
 * - `img.decode()` 完成后先绘制到 `640×800` 的 2× `<canvas>`，再以 `resolution: 2` 构造 `ImageSource` 与 `Texture`，
 *   使纹理逻辑尺寸严格为 `320×400`（`texture.width = 320`、`texture.height = 400`），与 2D SVG 脚底锚点 1:1 重合；
 * - 只在创建/换装/换切片且未命中缓存时栅格化，稳态帧循环零 SVG 栅格化、零字符串重建；
 * - LRU 只淘汰引用计数为 0 的纹理，绝不会把仍在角色身上显示的纹理 `destroy(true)`。
 */
import { ImageSource, Texture } from 'pixi.js';
import { RIG_PART_LOGICAL_H, RIG_PART_LOGICAL_W, RIG_PART_PIXEL_H, RIG_PART_PIXEL_W } from '../../../renderers/actor/character';

export interface PixiTextureEntry {
  readonly key: string;
  readonly texture: Texture;
  readonly logicalWidth: number;
  readonly logicalHeight: number;
}

interface CacheRecord {
  key: string;
  texture: Texture;
  refs: number;
  lastUsed: number;
  destroyed: boolean;
}

export interface PixiTextureCacheStats {
  readonly size: number;
  readonly maxEntries: number;
  readonly inFlight: number;
  readonly rasterizations: number;
  readonly hits: number;
  readonly evictions: number;
}

/** 把一份 SVG 光栅化为 2× canvas + resolution=2 的 Pixi Texture（纯异步，失败抛错由调用方处理） */
export async function rasterizeSvgPartTexture(svg: string, label: string): Promise<Texture> {
  const img = new Image();
  img.decoding = 'async';
  img.width = RIG_PART_PIXEL_W;
  img.height = RIG_PART_PIXEL_H;
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    img.src = url;
    if (typeof img.decode === 'function') {
      try {
        await img.decode();
      } catch {
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error(`SVG image load failed: ${label}`));
        });
      }
    } else {
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error(`SVG image load failed: ${label}`));
      });
    }
  } finally {
    URL.revokeObjectURL(url);
  }

  const canvas = document.createElement('canvas');
  canvas.width = RIG_PART_PIXEL_W;
  canvas.height = RIG_PART_PIXEL_H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas context unavailable for Pixi texture rasterization');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.clearRect(0, 0, RIG_PART_PIXEL_W, RIG_PART_PIXEL_H);
  ctx.drawImage(img, 0, 0, RIG_PART_PIXEL_W, RIG_PART_PIXEL_H);

  const source = new ImageSource({
    resource: canvas,
    resolution: 2,
  });
  const texture = new Texture({ source, label });
  texture.source.scaleMode = 'linear';
  return texture;
}

export class ActorPixiTextureCache {
  private readonly maxEntries: number;
  private readonly records = new Map<string, CacheRecord>();
  private readonly pending = new Map<string, Promise<CacheRecord>>();
  private clock = 1;
  private rasterizations = 0;
  private hits = 0;
  private evictions = 0;

  constructor(maxEntries = 256) {
    this.maxEntries = Math.max(16, Math.floor(maxEntries));
  }

  /** 获取（引用计数 +1）；并发同一 key 共享一次光栅化。返回的 texture 使用完必须调用 release(key)。 */
  acquire(key: string, svg: string): Promise<PixiTextureEntry> {
    const existing = this.records.get(key);
    if (existing && !existing.destroyed) {
      existing.refs += 1;
      existing.lastUsed = this.clock++;
      this.hits += 1;
      return Promise.resolve(this.toEntry(existing));
    }
    const inflight = this.pending.get(key);
    if (inflight) {
      return inflight.then((rec) => {
        rec.refs += 1;
        rec.lastUsed = this.clock++;
        return this.toEntry(rec);
      });
    }
    const task = rasterizeSvgPartTexture(svg, key)
      .then((texture) => {
        this.rasterizations += 1;
        // 创建即预留 1 个引用（属于首个 acquire 调用方），保证 evictIfNeeded 不会误删刚建好尚未交付的纹理
        const rec: CacheRecord = { key, texture, refs: 1, lastUsed: this.clock++, destroyed: false };
        this.records.set(key, rec);
        this.pending.delete(key);
        this.evictIfNeeded();
        return rec;
      })
      .catch((err: unknown) => {
        this.pending.delete(key);
        throw err;
      });
    this.pending.set(key, task);
    return task.then((rec) => this.toEntry(rec));
  }

  /** 释放一个引用（refs 归零后进入可被 LRU 淘汰池，不会立刻销毁，便于切回同造型零重绘） */
  release(key: string): void {
    const rec = this.records.get(key);
    if (!rec || rec.destroyed) return;
    rec.refs = Math.max(0, rec.refs - 1);
    rec.lastUsed = this.clock++;
    this.evictIfNeeded();
  }

  /** 清空所有未被引用的缓存纹理并销毁其 GPU/Canvas 资源 */
  pruneUnreferenced(): void {
    for (const [key, rec] of this.records) {
      if (rec.refs <= 0) this.destroyRecord(key, rec);
    }
  }

  destroyAll(): void {
    for (const [key, rec] of this.records) {
      if (!rec.destroyed) {
        rec.refs = 0;
        this.destroyRecord(key, rec);
      }
    }
    this.records.clear();
    this.pending.clear();
  }

  stats(): PixiTextureCacheStats {
    return {
      size: this.records.size,
      maxEntries: this.maxEntries,
      inFlight: this.pending.size,
      rasterizations: this.rasterizations,
      hits: this.hits,
      evictions: this.evictions,
    };
  }

  private toEntry(rec: CacheRecord): PixiTextureEntry {
    return { key: rec.key, texture: rec.texture, logicalWidth: RIG_PART_LOGICAL_W, logicalHeight: RIG_PART_LOGICAL_H };
  }

  private evictIfNeeded(): void {
    if (this.records.size <= this.maxEntries) return;
    const candidates = [...this.records.values()]
      .filter((r) => !r.destroyed && r.refs <= 0)
      .sort((a, b) => a.lastUsed - b.lastUsed);
    for (const rec of candidates) {
      if (this.records.size <= this.maxEntries) break;
      this.destroyRecord(rec.key, rec);
    }
  }

  private destroyRecord(key: string, rec: CacheRecord): void {
    if (rec.destroyed) return;
    rec.destroyed = true;
    this.records.delete(key);
    this.evictions += 1;
    // destroy(true) 同步释放 base texture / GPU 资源与 canvas 引用
    rec.texture.destroy(true);
  }
}

/** 校验纹理逻辑尺寸（供 bridge 自检 1:1 逻辑尺寸契约） */
export function textureLogicalSize(texture: Texture): { width: number; height: number; pixelWidth: number; pixelHeight: number; resolution: number } {
  const src = texture.source;
  return {
    width: texture.width,
    height: texture.height,
    pixelWidth: src.pixelWidth,
    pixelHeight: src.pixelHeight,
    resolution: src.resolution,
  };
}

let sharedRigTextureCache: ActorPixiTextureCache | null = null;

/** 全局共享角色部件纹理缓存（Lab、世界角色 rig 与建角预览共用同一 LRU 与引用计数） */
export function getSharedActorTextureCache(): ActorPixiTextureCache {
  if (!sharedRigTextureCache) sharedRigTextureCache = new ActorPixiTextureCache(320);
  return sharedRigTextureCache;
}
