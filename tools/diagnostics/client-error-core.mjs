/**
 * 跨工程共享的轻量错误采集纯逻辑（浏览器与 Node 通用，零顶层 DOM/网络副作用）：
 * - game-client（clientErrors.ts）与 TestHub 看板共用同一份同源堆栈帧提取实现；
 * - game-server（gm/clientError.ts）与 TestHub 错误日志模块共用同一个固定分钟窗口限流器实现。
 * 唯一源文件，禁止各端复制实现。TS 类型声明见同目录 client-error-core.d.mts。
 */

export const DEFAULT_FRAME_LIMITS = Object.freeze({
  maxFrames: 5,
  fileRe: /^[A-Za-z0-9_-]{1,96}\.m?js$/,
  posMax: 10_000_000,
});

export const DEFAULT_LIMITER_LIMITS = Object.freeze({
  perUserPerMin: 10,
  perIpPerMin: 3,
  globalPerMin: 120,
  maxKeys: 4096,
});

export function validFramePos(v, posMax = DEFAULT_FRAME_LIMITS.posMax) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= posMax;
}

/** 严格校验/清洗外部提交的 frames（服务端用）：最多 maxFrames 帧，只认 {file,line,column} 白名单键。 */
export function sanitizeStackFrames(frames, limits = {}) {
  const { maxFrames, fileRe, posMax } = { ...DEFAULT_FRAME_LIMITS, ...limits };
  if (!Array.isArray(frames) || maxFrames <= 0) return [];
  const out = [];
  for (const f of frames.slice(0, maxFrames)) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) continue;
    const keys = Object.keys(f);
    if (keys.length !== 3 || !keys.every((k) => k === 'file' || k === 'line' || k === 'column')) continue;
    if (typeof f.file !== 'string' || !fileRe.test(f.file)) continue;
    if (!validFramePos(f.line, posMax) || !validFramePos(f.column, posMax)) continue;
    out.push({ file: f.file, line: f.line, column: f.column });
  }
  return out;
}

/**
 * 从 Error.stack 提取同源构建产物文件名与行列（只取 basename，校验文件正则，绝不带目录、URL query 或参数）。
 * 与 game clientErrors.ts 原 extractStackFrames 同一算法；limits 可传 maxFrames/fileRe/posMax 覆盖。
 */
export function extractStackFrames(err, origin, limits = {}) {
  const { maxFrames, fileRe, posMax } = { ...DEFAULT_FRAME_LIMITS, ...limits };
  const stack = err && typeof err === 'object' ? err.stack : undefined;
  if (typeof stack !== 'string' || !stack) return [];
  let baseOrigin = origin;
  if (!baseOrigin && typeof location !== 'undefined') baseOrigin = location.origin;
  if (!baseOrigin) return [];
  let baseOriginUrl;
  try { baseOriginUrl = new URL(baseOrigin).origin; } catch { return []; }
  const out = [];
  const seen = new Set();
  const lines = stack.split('\n').slice(0, 40);
  for (const ln of lines) {
    if (out.length >= maxFrames) break;
    const re = /((?:https?:\/\/|\/)[^\s)@]+?):(\d+):(\d+)/g;
    let m;
    while ((m = re.exec(ln)) !== null) {
      try {
        const u = new URL(m[1], baseOriginUrl + '/');
        if (u.origin !== baseOriginUrl) continue;
        const file = u.pathname.slice(u.pathname.lastIndexOf('/') + 1);
        const line = Number(m[2]);
        const col = Number(m[3]);
        if (!fileRe.test(file) || !validFramePos(line, posMax) || !validFramePos(col, posMax)) continue;
        const key = `${file}:${line}:${col}`;
        if (seen.has(key)) break;
        seen.add(key);
        out.push({ file, line, column: col });
        break;
      } catch { /* 非法 URL 忽略 */ }
    }
  }
  return out;
}

/**
 * 进程内、固定分钟窗口、懒清理的有界限流器（原 game-server createClientErrorLimiter 实现单一来源）。
 */
export function createClientErrorLimiter(opts = {}) {
  const counts = new Map();
  const maxKeys = opts.maxKeys ?? DEFAULT_LIMITER_LIMITS.maxKeys;
  const globalPerMin = opts.globalPerMin ?? DEFAULT_LIMITER_LIMITS.globalPerMin;
  const perUserPerMin = opts.perUserPerMin ?? DEFAULT_LIMITER_LIMITS.perUserPerMin;
  const perIpPerMin = opts.perIpPerMin ?? DEFAULT_LIMITER_LIMITS.perIpPerMin;
  let currentMinute = -1;

  const ensureWindow = (minute) => {
    if (minute === currentMinute) return;
    for (const [k, v] of counts) if (v.minute !== minute) counts.delete(k);
    currentMinute = minute;
  };

  return {
    hit(userId, ip, realNowMs) {
      const now = Number.isFinite(realNowMs) ? realNowMs : Date.now();
      const minute = Math.floor(now / 60_000);
      ensureWindow(minute);

      const needed = [
        { key: 'g:', max: globalPerMin },
        userId !== null && userId !== undefined
          ? { key: `u:${userId}`, max: perUserPerMin }
          : { key: `ip:${ip}`, max: perIpPerMin },
      ];

      let newKeys = 0;
      for (const n of needed) {
        const cur = counts.get(n.key);
        if (cur && cur.minute === minute) {
          if (cur.count >= n.max) return false;
        } else {
          if (counts.size + newKeys >= maxKeys) return false;
          newKeys += 1;
        }
      }
      for (const n of needed) {
        const cur = counts.get(n.key);
        if (cur && cur.minute === minute) cur.count += 1;
        else counts.set(n.key, { minute, count: 1 });
      }
      return true;
    },
  };
}
