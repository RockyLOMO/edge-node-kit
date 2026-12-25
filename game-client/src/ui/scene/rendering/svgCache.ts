/**
 * 有界 SVG 模板 / 角色外观缓存与作用域隔离工具（Doc 39 §4.2 / M4 & M6）。
 *
 * 严格遵循公共层性能边界：
 * - 缓存仅存储不可变纯 SVG 字符串模板，绝不缓存可变 DOM 节点、事件监听或业务状态；
 * - 有界条目数与估算字节预算（LRU 淘汰），支持显式版本号失效与场景清理；
 * - 取出渲染到页面时自动经 `scopeIds(markup, svgUid())` 生成独立 defs/gradient/clipPath/mask 实例 ID；
 * - `buildActorAppearanceKey` 包含全部影响画面的外观/服饰/制服/朝向/姿态/左右手与背部装备参数，
 *   绝不把位置 (x, y) 纳入 key，确保人物移动零重绘。
 */
import { SLOTS, type Expression, type FacingDir, type HumanBodyProfileId, type Look, type NpcUniform, type Pose, type Species } from '../../../core/types';
import type { CharacterEquippedBagsView } from '../../../renderers/inventory/bagArt';
import type { ActorGesture, CharacterProp } from '../../../renderers/actor/character';
import { scopeIds, svgUid } from '../../../renderers/uid';
import { registerCacheMetricsProvider } from './renderDiagnostics';

export interface BoundedSvgCacheOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly version?: string;
}

interface CacheEntry {
  readonly markup: string;
  readonly bytes: number;
}

export class BoundedSvgCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private version: string;
  private readonly map = new Map<string, CacheEntry>();
  private totalBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private readonly unregisterMetrics: () => void;

  constructor(opts: BoundedSvgCacheOptions = {}) {
    this.maxEntries = Math.max(8, opts.maxEntries ?? 96);
    this.maxBytes = Math.max(32_768, opts.maxBytes ?? 2 * 1024 * 1024);
    this.version = opts.version ?? '1';
    this.unregisterMetrics = registerCacheMetricsProvider(() => ({
      entries: this.map.size,
      bytes: this.totalBytes,
    }));
  }

  get size(): number {
    return this.map.size;
  }

  get estimatedBytes(): number {
    return this.totalBytes;
  }

  get stats(): Readonly<{ entries: number; bytes: number; hits: number; misses: number; evictions: number; version: string }> {
    return {
      entries: this.map.size,
      bytes: this.totalBytes,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      version: this.version,
    };
  }

  setVersion(nextVersion: string): void {
    if (nextVersion === this.version) return;
    this.version = nextVersion;
    this.clear();
  }

  /**
   * 获取或构建不可变 SVG 模板；若 `isolateIds` 为 true（默认），每次返回均自动隔离内部 defs/id 引用，
   * 保证同一缓存模板同屏多处挂载时渐变/裁剪 ID 零冲突。
   */
  getOrCreate(key: string, builder: () => string, isolateIds = true): string {
    const fullKey = `${this.version}::${key}`;
    const existing = this.map.get(fullKey);
    let raw: string;
    if (existing !== undefined) {
      this.hits += 1;
      // LRU refresh
      this.map.delete(fullKey);
      this.map.set(fullKey, existing);
      raw = existing.markup;
    } else {
      this.misses += 1;
      raw = builder();
      const bytes = raw.length * 2;
      if (bytes <= this.maxBytes) {
        this.map.set(fullKey, { markup: raw, bytes });
        this.totalBytes += bytes;
        this.evictIfNeeded();
      }
    }
    return isolateIds ? scopeIds(raw, svgUid()) : raw;
  }

  delete(key: string): boolean {
    const fullKey = `${this.version}::${key}`;
    const entry = this.map.get(fullKey);
    if (!entry) return false;
    this.map.delete(fullKey);
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
    return true;
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }

  dispose(): void {
    this.clear();
    this.unregisterMetrics();
  }

  private evictIfNeeded(): void {
    while (this.map.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const entry = this.map.get(oldestKey);
      this.map.delete(oldestKey);
      if (entry) {
        this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
      }
      this.evictions += 1;
    }
  }
}

/** 进程级共享有界 SVG 模板缓存（供各物理地图角色/宠物/静态重复资产复用，受容量与字节上限保护） */
export const sharedSvgTemplateCache = new BoundedSvgCache({
  maxEntries: 120,
  maxBytes: 2 * 1024 * 1024,
  version: 'v1',
});

export interface ActorAppearanceKeyInput {
  readonly look: Partial<Look> | null | undefined;
  readonly facing?: FacingDir;
  readonly pose?: Pose;
  readonly floorSit?: boolean;
  readonly expression?: Expression;
  readonly species?: Species;
  readonly uniform?: NpcUniform;
  readonly bodyProfile?: HumanBodyProfileId;
  readonly gesture?: ActorGesture;
  readonly bathMode?: boolean;
  readonly sleeping?: boolean;
  readonly still?: boolean;
  readonly shadow?: boolean;
  readonly prop?: CharacterProp;
  readonly propItems?: readonly string[];
  readonly equippedBags?: CharacterEquippedBagsView;
  readonly leftHandheldId?: string | null;
  readonly rightHandheldId?: string | null;
}

/**
 * 构建确定性角色外观 key（不含位置 x/y）：
 * 仅当发型/发色/服装/肤色/制服/体型/朝向/姿态/真实装备/道具变化时才变更 key。
 */
export function buildActorAppearanceKey(input: ActorAppearanceKeyInput): string {
  const app = input.look?.appearance;
  const o = input.look?.outfit;
  const bags = input.equippedBags;
  // 47 号 §4.3：包具带实例 ID（模板里写了 data-bag-id），同款不同实例不能共用同一份模板
  const bagPart = bags
    ? [
        bags.backBag ? `${bags.backBag.defId}:${bags.backBag.skinId ?? ''}:${bags.backBag.instanceId}` : '',
        bags.leftHandBag ? `${bags.leftHandBag.defId}:${bags.leftHandBag.skinId ?? ''}:${bags.leftHandBag.instanceId}` : '',
        bags.rightHandBag ? `${bags.rightHandBag.defId}:${bags.rightHandBag.skinId ?? ''}:${bags.rightHandBag.instanceId}` : '',
        bags.leftHandheldId ?? '',
        bags.rightHandheldId ?? '',
      ].join(',')
    : 'legacy';

  return [
    app?.skin ?? '',
    app?.eyes ?? '',
    app?.bodyType ?? 'girl',
    // 全部造型槽位（按 SLOTS 顺序，新增袜子 / 手套不会漏进 key）
    o ? SLOTS.map((slot) => o[slot] ?? '').join('|') : '',
    input.facing ?? 'down',
    input.pose ?? 'stand',
    input.floorSit ? '1' : '0',
    input.expression ?? 'smile',
    input.species ?? 'human',
    input.uniform ?? '',
    input.bodyProfile ?? '',
    input.gesture ?? 'none',
    input.bathMode ? '1' : '0',
    input.sleeping ? '1' : '0',
    input.still ? '1' : '0',
    input.shadow === false ? '0' : '1',
    input.prop ?? 'none',
    input.propItems?.join(',') ?? '',
    bagPart,
    input.leftHandheldId ?? '',
    input.rightHandheldId ?? '',
  ].join('#');
}
