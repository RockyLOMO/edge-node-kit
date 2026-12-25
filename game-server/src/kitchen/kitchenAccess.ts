/**
 * 66 号 §6.3：厨房访问票据（进程内、按 userId/characterId 只保留一条当前访问，不进普通存档）。
 *
 * - accessId 由服务端随机 UUID 生成，绑定 userId、characterId、当前登录会话（tokenHash + generation）、
 *   当前标签页写入会话（x-play-session + writerEpoch）与数据代次（x-data-epoch），以及地点
 *   （home / bakery / town；town 仅用于小镇随身赠送）；
 * - 12 小时到期；每次签发先清理全部过期项；活跃记录达到 4096 条时拒绝新增（调用方提示稍后重试）；
 * - 同一角色再次 enter 直接替换旧访问（旧 accessId 立即失效）；leave 只注销与该角色当前记录完全匹配的 accessId，
 *   因此旧页面迟到的 leave 不会把新进入的访问注销掉；被接管标签页的旧票据也因 writer 绑定不匹配而失效；
 * - 服务重启后本存储为空，旧票据一律失效，需重新进入签发。
 */
import { randomUUID } from 'node:crypto';
import type { KitchenAccessMapId } from '../../../shared/protocol.ts';
export type { KitchenAccessMapId };

export const KITCHEN_ACCESS_TTL_MS = 12 * 60 * 60_000;
export const MAX_KITCHEN_ACCESS_RECORDS = 4096;

export interface KitchenAccessWriterBinding {
  /** 当前标签页写入会话（x-play-session）。同一登录 Cookie 可能同时开多个标签页，必须分开绑定。 */
  readonly playSessionId: string;
  /** 当前写入代次（x-writer-epoch）。角色被接管后旧标签页的票据失效。 */
  readonly writerEpoch: number;
  /** 当前数据代次（x-data-epoch）。存储升级 / 恢复后旧票据失效。 */
  readonly dataEpoch: number;
}

export interface KitchenAccessRecord extends KitchenAccessWriterBinding {
  readonly accessId: string;
  readonly userId: string;
  readonly characterId: string;
  readonly sessionTokenHash: string;
  readonly generation: number;
  readonly mapId: KitchenAccessMapId;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

export interface IssueKitchenAccessInput extends KitchenAccessWriterBinding {
  readonly userId: string;
  readonly characterId: string;
  readonly sessionTokenHash: string;
  readonly generation: number;
  readonly mapId: KitchenAccessMapId;
  readonly nowMs: number;
}

export type IssueKitchenAccessResult =
  | { readonly ok: true; readonly record: KitchenAccessRecord }
  | { readonly ok: false; readonly code: 'KITCHEN_ACCESS_FULL' };

export interface VerifyKitchenAccessInput extends KitchenAccessWriterBinding {
  readonly accessId: string;
  readonly userId: string;
  readonly characterId: string;
  readonly sessionTokenHash: string;
  readonly generation: number;
  readonly mapId: KitchenAccessMapId;
  readonly nowMs: number;
}

export class KitchenAccessStore {
  private readonly records = new Map<string, KitchenAccessRecord>();
  private readonly ids = new Set<string>();
  private readonly newId: () => string;

  constructor(opts?: { newId?: () => string }) {
    this.newId = opts?.newId ?? (() => randomUUID());
  }

  private keyOf(userId: string, characterId: string): string {
    return `${userId}\u0000${characterId}`;
  }

  private deleteKey(key: string): void {
    const rec = this.records.get(key);
    if (!rec) return;
    this.records.delete(key);
    this.ids.delete(rec.accessId);
  }

  /** 清理已过期记录（签发和读取活跃数量前调用） */
  purgeExpired(nowMs: number): void {
    for (const [key, rec] of [...this.records]) {
      if (rec.expiresAtMs <= nowMs) this.deleteKey(key);
    }
  }

  /** 当前活跃记录数（顺手清理过期项） */
  activeCount(nowMs: number): number {
    this.purgeExpired(nowMs);
    return this.records.size;
  }

  /** 为角色签发新访问并替换旧访问；活跃记录达到上限时拒绝 */
  issue(input: IssueKitchenAccessInput): IssueKitchenAccessResult {
    this.purgeExpired(input.nowMs);
    const key = this.keyOf(input.userId, input.characterId);
    if (!this.records.has(key) && this.records.size >= MAX_KITCHEN_ACCESS_RECORDS) {
      return { ok: false, code: 'KITCHEN_ACCESS_FULL' };
    }
    let accessId = this.newId();
    if (!accessId || this.ids.has(accessId)) accessId = randomUUID();
    while (this.ids.has(accessId)) accessId = randomUUID();
    this.deleteKey(key);
    const record: KitchenAccessRecord = {
      accessId,
      userId: input.userId,
      characterId: input.characterId,
      sessionTokenHash: input.sessionTokenHash,
      generation: input.generation,
      playSessionId: input.playSessionId,
      writerEpoch: input.writerEpoch,
      dataEpoch: input.dataEpoch,
      mapId: input.mapId,
      issuedAtMs: input.nowMs,
      expiresAtMs: input.nowMs + KITCHEN_ACCESS_TTL_MS,
    };
    this.records.set(key, record);
    this.ids.add(accessId);
    return { ok: true, record };
  }

  /** 校验票据：必须存在、未过期，且用户 / 角色 / 登录代际 / 地图全部匹配 */
  verify(input: VerifyKitchenAccessInput): KitchenAccessRecord | null {
    const key = this.keyOf(input.userId, input.characterId);
    const rec = this.records.get(key);
    if (!rec) return null;
    if (rec.expiresAtMs <= input.nowMs) {
      this.deleteKey(key);
      return null;
    }
    if (
      rec.accessId !== input.accessId ||
      rec.userId !== input.userId ||
      rec.characterId !== input.characterId ||
      rec.sessionTokenHash !== input.sessionTokenHash ||
      rec.generation !== input.generation ||
      rec.playSessionId !== input.playSessionId ||
      rec.writerEpoch !== input.writerEpoch ||
      rec.dataEpoch !== input.dataEpoch ||
      rec.mapId !== input.mapId
    ) {
      return null;
    }
    return rec;
  }

  /** 离场：只有当票据与该角色当前记录完全匹配时才注销，返回是否真的注销 */
  release(input: VerifyKitchenAccessInput): boolean {
    const key = this.keyOf(input.userId, input.characterId);
    const rec = this.records.get(key);
    if (!rec) return false;
    if (
      rec.accessId !== input.accessId ||
      rec.userId !== input.userId ||
      rec.characterId !== input.characterId ||
      rec.sessionTokenHash !== input.sessionTokenHash ||
      rec.generation !== input.generation ||
      rec.playSessionId !== input.playSessionId ||
      rec.writerEpoch !== input.writerEpoch ||
      rec.dataEpoch !== input.dataEpoch ||
      rec.mapId !== input.mapId
    ) {
      return false;
    }
    this.deleteKey(key);
    return rec.expiresAtMs > input.nowMs;
  }

  /** 只读查询某个角色当前票据（供测试 / 诊断） */
  current(userId: string, characterId: string): KitchenAccessRecord | undefined {
    return this.records.get(this.keyOf(userId, characterId));
  }

  clear(): void {
    this.records.clear();
    this.ids.clear();
  }
}
