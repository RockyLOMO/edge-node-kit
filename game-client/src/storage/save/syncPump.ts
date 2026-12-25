import { ApiError, NetworkError } from '../../auth/api';
import { MAX_BATCH, MAX_BATCH_BYTES, type ActionResult, type PendingAction, PendingActions } from './pendingActions';
import { asEquipment } from './actionPolicy';

export type Connection = 'online' | 'offline' | 'expired' | 'revoked';
export type Lookup = Omit<ActionResult, 'status'> & { status: ActionResult['status'] | 'pending' | 'missing' };
export interface PumpTransport {
  verify(): Promise<void>;
  query(ids: string[]): Promise<Lookup[]>;
  reconcileTransactions?(): Promise<void>;
  hasTransactions?(): boolean;
  transactionsRefreshed?(): void;
  refresh(): Promise<void>;
  send(batch: readonly PendingAction[]): Promise<readonly ActionResult[]>;
  headerBytes(): number;
  settled(removed: readonly PendingAction[], results: readonly ActionResult[]): Promise<void>;
  changed(state: Connection): void;
}

const retryDelay = [1000, 2000, 4000, 8000, 15000];
const isUnavailable = (e: unknown) => !(e instanceof ApiError) || e.status >= 500 || e.status === 429 || e.status === 408;

/** 一个角色的一条发送链。封包和业务命令在同一条链上执行，页面隐藏后不启动自动重试。 */
export class SyncPump {
  private disposed = false;
  private hidden = false;
  private timer?: ReturnType<typeof setTimeout>;
  private nextAt = Infinity;
  private backoff = 0;
  private mustCheck = false;
  private lastProbe = -Infinity;
  private state: Connection = 'online';
  private draining?: Promise<boolean>;
  private chain: Promise<unknown> = Promise.resolve();
  private exclusiveCount = 0;
  private split = MAX_BATCH;
  constructor(readonly queue: PendingActions, private readonly io: PumpTransport) {}

  get connection(): Connection { return this.state; }
  get busy(): boolean { return this.queue.size > 0 || this.exclusiveCount > 0 || Boolean(this.io.hasTransactions?.()); }

  private cancelTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.nextAt = Infinity;
  }

  private setState(state: Connection): void {
    if (this.disposed || this.state === state) return;
    this.state = state;
    this.io.changed(state);
  }

  private schedule(at: number, replace = false): void {
    if (this.disposed || this.hidden || this.frozen || (!replace && this.nextAt <= at)) return;
    this.cancelTimer();
    this.nextAt = at;
    this.timer = setTimeout(() => {
      this.cancelTimer();
      void this.flush(true);
    }, Math.max(0, at - Date.now()));
  }

  get frozen(): boolean { return this.state === 'expired' || this.state === 'revoked'; }

  added(): void {
    if (this.disposed || this.hidden || this.frozen || !this.queue.size) return;
    if (this.state === 'offline') {
      if (this.timer === undefined && !this.draining) this.schedule(Date.now() + retryDelay[this.backoff]);
      return;
    }
    const first = this.queue.actions[0];
    const last = this.queue.actions.at(-1)!;
    const due = Math.min(first.createdAt + 5000, last.queuedAt + (last.urgent ? 500 : 1000));
    if (this.queue.size >= MAX_BATCH || this.queue.byteLength + this.io.headerBytes() + this.queue.size - 1 >= MAX_BATCH_BYTES) {
      this.schedule(Date.now());
    } else this.schedule(due, !this.queue.actions.some(item => item.urgent && item !== last));
  }

  offline(): void {
    if (this.disposed || this.frozen) return;
    this.mustCheck = true;
    this.setState('offline');
    this.cancelTimer();
    if (this.queue.size || this.io.hasTransactions?.()) this.schedule(Date.now() + retryDelay[this.backoff]);
  }

  resume(): void {
    if (this.disposed || this.frozen) return;
    this.hidden = false;
    this.mustCheck = true;
    this.schedule(Math.max(Date.now(), this.lastProbe + 1000), true);
  }

  suspend(): void {
    this.hidden = true;
    this.cancelTimer();
    if (this.queue.size && this.state === 'online') void this.flush();
  }

  freeze(state: 'expired' | 'revoked'): void {
    this.cancelTimer();
    this.setState(state);
  }

  reauthorize(): void {
    if (this.state !== 'expired') return;
    this.setState('offline');
    this.resume();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTimer();
  }

  private async settle(results: readonly ActionResult[]): Promise<void> {
    if (this.disposed || this.frozen) return;
    const removed = this.queue.settle(results);
    if (removed.length) await this.io.settled(removed, results);
  }

  private async recover(): Promise<void> {
    this.lastProbe = Date.now();
    await this.io.verify();
    if (this.disposed || this.frozen) return;
    await this.io.reconcileTransactions?.();
    if (this.disposed || this.frozen) return;
    const unknown = this.queue.actions.filter(entry => entry.uncertain);
    const resolved: ActionResult[] = [];
    let waiting = false;
    for (let start = 0; start < unknown.length; start += MAX_BATCH) {
      const entries = unknown.slice(start, start + MAX_BATCH);
      const found = await this.io.query(entries.map(e => e.wire.opId));
      if (this.disposed || this.frozen) return;
      for (const entry of entries) {
        const result = found.find(r => r.opId === entry.wire.opId);
        if (!result || result.status === 'pending') { waiting = true; continue; }
        if (result.status === 'missing') entry.uncertain = false;
        else resolved.push({ ...result, status: result.status });
      }
    }
    await this.io.refresh();
    if (this.disposed || this.frozen) return;
    this.io.transactionsRefreshed?.();
    await this.settle(resolved);
    if (waiting) throw new NetworkError();
    this.mustCheck = false;
    this.backoff = 0;
    this.setState('online');
    this.io.changed(this.state);
  }

  private later(error: unknown): void {
    if (this.disposed || this.frozen) return;
    if (error instanceof ApiError && !isUnavailable(error)) {
      this.freeze(error.status === 401 ? 'expired' : 'revoked');
      return;
    }
    this.setState('offline');
    this.mustCheck = true;
    const delay = retryDelay[this.backoff] * (0.8 + Math.random() * 0.4);
    this.backoff = Math.min(this.backoff + 1, retryDelay.length - 1);
    const minimum = error instanceof ApiError ? Number(error.details?.retryAfterMs) || 0 : 0;
    this.schedule(Date.now() + Math.max(delay, minimum), true);
  }

  private async drain(probe: boolean): Promise<boolean> {
    if (this.disposed || this.frozen || (!probe && this.state === 'offline')) return false;
    this.cancelTimer();
    try {
      if (this.mustCheck) await this.recover();
      if (this.mustCheck || this.disposed || this.frozen) return false;
      while (!this.disposed && !this.frozen && this.queue.size) {
        const first = this.queue.actions[0];
        const index = this.queue.actions.findIndex(item => asEquipment(item.action) !== undefined || item.kitchen !== undefined || item.blob !== undefined);
        const limit = Math.min(this.split, index < 0 ? MAX_BATCH : index || 1);
        const batch = this.queue.seal(this.io.headerBytes(), limit);
        if (!batch.length) {
          await this.settle([{ opId: first.wire.opId, status: 'rejected', reason: 'TOO_LARGE' }]);
          continue;
        }
        for (const entry of batch) entry.uncertain = true;
        let results: readonly ActionResult[];
        try {
          results = await this.io.send(batch);
        } catch (error) {
          if (!(error instanceof ApiError) || isUnavailable(error) || this.disposed) throw error;
          const code: string = error.code;
          if (error.status === 401 || error.status === 403 || error.status === 404 ||
              ['WRITER_EPOCH_STALE', 'DATA_EPOCH_STALE', 'CHARACTER_KICKED', 'SESSION_REVOKED'].includes(code)) throw error;
          for (const entry of batch) entry.uncertain = false;
          if (error.status === 409 && ['VERSION_CONFLICT', 'SAVE_CONFLICT'].includes(code)) {
            await this.io.refresh();
            if (first.conflicts++ === 0) continue;
          }
          if ((error.status === 400 || error.status === 413) && batch.length > 1) {
            this.split = 1;
            continue;
          }
          results = [{ opId: first.wire.opId, status: 'rejected', reason: code }];
        }
        if (this.disposed || this.frozen) return false;
        const ids = new Set(batch.map(item => item.wire.opId));
        const confirmed = results.filter(item => ids.has(item.opId) && (item.status === 'applied' || item.status === 'rejected'));
        this.split = MAX_BATCH;
        await this.settle(confirmed);
        if (this.queue.actions.some(item => item.uncertain)) throw new NetworkError();
      }
      return !this.disposed && !this.frozen;
    } catch (error) {
      this.later(error);
      return false;
    }
  }

  private serialize<T>(job: () => Promise<T>): Promise<T> {
    const result = this.chain.then(job, job);
    this.chain = result.catch(() => undefined);
    return result;
  }

  flush(probe = false): Promise<boolean> {
    if (this.draining) return this.draining;
    const run = this.serialize(() => this.drain(probe)).finally(() => {
      this.draining = undefined;
      if (this.queue.size && !this.timer) this.added();
    });
    this.draining = run;
    return run;
  }

  /** 权威交易只在前置操作全部确认后由原业务网关发起。失败不自动重发交易。 */
  exclusive<T>(job: () => Promise<T>): Promise<T> {
    this.exclusiveCount++;
    this.io.changed(this.state);
    return this.serialize(async () => {
      if (!await this.drain(false) || this.disposed || this.frozen) throw new NetworkError();
      try { return await job(); }
      catch (error) {
        if (isUnavailable(error) || (error instanceof ApiError && ([401, 403].includes(error.status) ||
            ['WRITER_EPOCH_STALE', 'DATA_EPOCH_STALE', 'CHARACTER_KICKED', 'SESSION_REVOKED'].includes(error.code)))) this.later(error);
        throw error;
      }
    }).finally(() => {
      this.exclusiveCount--;
      if (!this.disposed) this.io.changed(this.state);
    });
  }
}
