/**
 * 薄共享外层受管租约执行池（纯执行机制，无 CPU 准入、扩路或目标负载算法）：
 * - 并发 run() 共享同一次外层 withHeavyLease 会话，把外层 leaseInfo.env 传给 fn；
 * - 会话内引用计数（含等待租约就绪的任务）归零后给 idleMs 宽限再释放外层租约，期间新任务取消释放并复用；
 * - 外层会话异常退出时拒绝尚未就绪的等待者并重置会话，已开始执行的 fn 只由 fn 自身 Promise 决定。
 */
export function createLeasePool({
  loadResources = () => import('../../tools/agent/resources.mjs'),
  idleMs = 15_000,
} = {}) {
  const idleDelayMs = Number.isFinite(idleMs) && idleMs >= 0 ? idleMs : 15_000;
  const sessions = new Set();
  let active = null;
  let closed = false;

  const clearIdle = (s) => {
    if (s.idleTimer) {
      clearTimeout(s.idleTimer);
      s.idleTimer = null;
    }
  };

  const endOuter = (s) => {
    if (s.ended || s.ending) return;
    s.ending = true;
    clearIdle(s);
    if (active === s) active = null;
    s.releaseOuter?.();
  };

  const maybeReleaseOuter = (s) => {
    if (s.ended || s.ending || s.count > 0) return;
    clearIdle(s);
    if (!s.closing && idleDelayMs > 0) {
      s.idleTimer = setTimeout(() => {
        s.idleTimer = null;
        if (s.count === 0 && !s.ended && !s.ending) endOuter(s);
      }, idleDelayMs);
      s.idleTimer.unref?.();
      return;
    }
    endOuter(s);
  };

  const openSession = (hardCapPercent) => {
    const s = {
      count: 0,
      ready: false,
      ended: false,
      ending: false,
      closing: false,
      idleTimer: null,
      leaseEnv: null,
      error: null,
      releaseOuter: null,
      readyPromise: null,
      resolveReady: null,
      rejectReady: null,
      settledPromise: null,
    };
    s.readyPromise = new Promise((resolve, reject) => {
      s.resolveReady = resolve;
      s.rejectReady = reject;
    });
    // 若外层在无人 await 时即失败，避免未处理的 Promise rejection 触发 agent 的 fatal 处理。
    s.readyPromise.catch(() => {});
    sessions.add(s);

    s.settledPromise = (async () => {
      try {
        const mod = await loadResources();
        const withHeavyLease = mod?.withHeavyLease ?? mod?.default?.withHeavyLease;
        if (typeof withHeavyLease !== 'function') throw new Error('withHeavyLease is unavailable');
        await withHeavyLease(async (leaseInfo) => {
          const env = leaseInfo?.env;
          s.leaseEnv = env && typeof env === 'object'
            ? env
            : (leaseInfo?.token ? { XIAOWANG_HEAVY_LEASE: leaseInfo.token } : {});
          s.ready = true;
          s.resolveReady(s.leaseEnv);
          await new Promise((resolve) => {
            s.releaseOuter = resolve;
            if (s.ending || s.closing || closed) resolve();
          });
        }, {
          taskId: 'testhub-multi-instance',
          ...(Number.isFinite(hardCapPercent) ? { hardCapPercent } : {}),
        });
      } catch (error) {
        s.error = error ?? new Error('shared lease failed');
      } finally {
        s.ended = true;
        clearIdle(s);
        sessions.delete(s);
        if (active === s) active = null;
        if (!s.ready) s.rejectReady(s.error ?? new Error('shared lease session ended before ready'));
      }
    })();
    s.settledPromise.catch(() => {});
    return s;
  };

  async function run(fn, { hardCapPercent, signal } = {}) {
    void signal; // abort 语义由调用方 fn 自己处理，run 只保证租约生命周期覆盖 fn。
    if (typeof fn !== 'function') throw new TypeError('leasePool.run requires a function');
    if (closed) throw new Error('lease pool is closed');
    let s = active;
    if (!s || s.ended || s.ending) {
      s = openSession(hardCapPercent);
      active = s;
    }
    clearIdle(s);
    s.count += 1;
    try {
      const leaseEnv = await s.readyPromise;
      if (s.ended) throw s.error ?? new Error('shared lease session ended');
      return await fn(leaseEnv);
    } finally {
      s.count -= 1;
      if (s.count === 0) maybeReleaseOuter(s);
    }
  }

  async function close() {
    closed = true;
    for (const s of [...sessions]) {
      s.closing = true;
      clearIdle(s);
      if (s.count === 0) endOuter(s);
    }
    await Promise.all([...sessions].map((s) => s.settledPromise));
  }

  return { run, close };
}
