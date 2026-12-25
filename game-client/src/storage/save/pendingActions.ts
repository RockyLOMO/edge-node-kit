/** 一次游戏会话内的意图。只保留业务参数，不复制角色视图。 */
import type { Action, SceneId } from '../../core/types';
import type { KitchenMove } from './kitchenPlan';

import { PLAY_BATCH_MAX_ACTIONS, PLAY_BATCH_MAX_BYTES } from '../../../../shared/save/playProtocol';
const textEncoder = new TextEncoder();
export const encodedBytes = (input: unknown): number => textEncoder.encode(JSON.stringify(input)).length;
export const MAX_BATCH: number = PLAY_BATCH_MAX_ACTIONS;
export const MAX_BATCH_BYTES = PLAY_BATCH_MAX_BYTES;
export const MAX_PENDING = 4096;
export const MAX_PENDING_BYTES = 4 * 1024 * 1024;
export const MAX_PHOTOS = 8;
export const MAX_PHOTO_BYTES = 16 * 1024 * 1024;
export type Intent = { type: string } & Record<string, unknown>;
export interface ActionEnvelope {
  opId: string;
  sequence: number;
  mapId: SceneId;
  dependsOn: string[];
  action: Intent;
}
export interface ActionDraft {
  action: Intent;
  preview?: Action;
  kitchen?: KitchenMove;
  keys: readonly string[];
  mergeKey?: string;
  urgent?: boolean;
  blob?: Blob;
}
export interface PendingAction extends ActionDraft {
  readonly wire: ActionEnvelope;
  readonly bytes: number;
  readonly createdAt: number;
  readonly queuedAt: number;
  sealed: boolean;
  uncertain: boolean;
  conflicts: number;
}
export interface ActionResult {
  opId: string;
  status: 'applied' | 'rejected';
  reason?: string;
}

export class PendingActions {
  private readonly entries: PendingAction[] = [];
  private readonly owners = new Map<string, string>();
  private sequence = 0;
  private bytes = 0;
  private photoCount = 0;
  private photoBytes = 0;
  private blocked = false;

  reserveSequence(): number { return ++this.sequence; }
  get size(): number { return this.entries.length; }
  get byteLength(): number { return this.bytes; }
  get photos(): number { return this.photoCount; }
  get full(): boolean { return this.blocked; }
  get actions(): readonly PendingAction[] { return this.entries; }

  /** 入队与试算在同一同步调用内完成。超额时不试算，试算抛错时不改动原队列。 */
  add(mapId: SceneId, draft: ActionDraft, preview?: (wire: ActionEnvelope) => void, now = Date.now()): PendingAction | null {
    const tail = this.entries.at(-1);
    const replace = tail && !tail.sealed && tail.wire.mapId === mapId &&
      draft.mergeKey !== undefined && draft.mergeKey === tail.mergeKey ? tail : undefined;
    const dependsOn = replace ? replace.wire.dependsOn :
      [...new Set(draft.keys.map(key => this.owners.get(key)).filter((id): id is string => id !== undefined))];
    const wire: ActionEnvelope = { opId: crypto.randomUUID(), sequence: this.sequence + 1, mapId, dependsOn, action: draft.action };
    const bytes = encodedBytes(wire);
    // 为会话、批号和版本保留头部空间；大图二进制不占 JSON 配额。
    if (bytes > MAX_BATCH_BYTES - 256) return null;
    const nextBytes = this.bytes + bytes - (replace?.bytes ?? 0);
    const nextCount = this.size + (replace ? 0 : 1);
    const blob = draft.blob;
    if (blob && (blob.size > 4 * 1024 * 1024 || this.photoCount >= MAX_PHOTOS || this.photoBytes + blob.size > MAX_PHOTO_BYTES)) return null;
    if (nextCount > MAX_PENDING || nextBytes > MAX_PENDING_BYTES ||
      (this.blocked && (!replace || nextBytes > this.bytes))) {
      this.blocked = true;
      return null;
    }
    preview?.(wire);
    this.sequence++;
    const entry: PendingAction = { ...draft, createdAt: replace?.createdAt ?? now, queuedAt: now, bytes, wire,
      sealed: false, uncertain: false, conflicts: 0 };
    if (replace) this.entries.pop();
    if (blob) { this.photoCount++; this.photoBytes += blob.size; }
    this.entries.push(entry);
    this.bytes = nextBytes;
    for (const key of entry.keys) this.owners.set(key, wire.opId);
    // 始终在入队时完成可合并项压缩，到达 80% 时已无相邻同键的未封包项。
    return entry;
  }

  /** 只对准备发出的前缀封包。失联重试的项不可再合并或改写。 */
  seal(headerBytes: number, limit = MAX_BATCH): PendingAction[] {
    const batch: PendingAction[] = [];
    let size = headerBytes;
    for (const entry of this.entries) {
      if (batch.length >= Math.min(limit, MAX_BATCH) || size + entry.bytes + (batch.length ? 1 : 0) > MAX_BATCH_BYTES) break;
      size += entry.bytes + (batch.length ? 1 : 0);
      entry.sealed = true;
      batch.push(entry);
    }
    return batch;
  }

  /** 服务端逐项确认；被拒项只级联撤销有直接或间接依赖的操作。 */
  settle(results: readonly ActionResult[]): PendingAction[] {
    if (results.length === 0) return [];
    const states = new Map(results.map(r => [r.opId, r.status]));
    const removed: PendingAction[] = [];
    const rejected = new Set<string>();
    let write = 0;
    for (const entry of this.entries) {
      const { opId, dependsOn } = entry.wire;
      const state = states.get(opId);
      if (state === 'rejected' || (state !== 'applied' && dependsOn.some(id => rejected.has(id)))) rejected.add(opId);
      if (state || rejected.has(opId)) {
        this.bytes -= entry.bytes;
        if (entry.blob) { this.photoCount--; this.photoBytes -= entry.blob.size; }
        for (const key of entry.keys) if (this.owners.get(key) === opId) this.owners.delete(key);
        removed.push(entry);
      } else if (!entry.sealed && dependsOn.some(id => states.get(id) === 'applied')) {
        // 独立业务接口已确认的依赖不在普通意图日志中；只对尚未封包的后续操作去掉已满足的条件。
        const wire = { ...entry.wire, dependsOn: dependsOn.filter(id => states.get(id) !== 'applied') };
        const bytes = encodedBytes(wire);
        this.entries[write++] = { ...entry, wire, bytes };
        this.bytes += bytes - entry.bytes;
      } else this.entries[write++] = entry;
    }
    this.entries.length = write;
    if (write < MAX_PENDING * 0.7 && this.bytes < MAX_PENDING_BYTES * 0.7) this.blocked = false;
    return removed;
  }
}
