/**
 * 按 UTC 日期滚动的 JSONL 落盘流（零第三方依赖、无定时器）：
 * - 文件名固定为 game-server-YYYY-MM-DD.jsonl，追加写，跨日首条写入时自动切文件；
 * - 启动时顺手清理超过 31 天的历史文件（只删该目录下严格匹配命名规则的文件），不删除当天文件；
 * - 任何单文件 IO 错误静默丢弃当前块，绝不让日志写盘异常打挂游戏服务。
 */
import { createWriteStream, mkdirSync, readdirSync, unlinkSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';

export const LOG_FILE_RE = /^game-server-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const RETENTION_MS = 31 * 86_400_000;

export function createDailyLogStream(dir: string, nowMs: () => number = () => Date.now()): Writable {
  mkdirSync(dir, { recursive: true });
  try {
    const cutoff = nowMs() - RETENTION_MS;
    for (const name of readdirSync(dir)) {
      const m = LOG_FILE_RE.exec(name);
      if (!m) continue;
      const dayMs = Date.parse(`${m[1]}T00:00:00.000Z`);
      if (Number.isFinite(dayMs) && dayMs < cutoff) {
        try { unlinkSync(join(dir, name)); } catch { /* 占用中跳过 */ }
      }
    }
  } catch { /* 清理失败不影响服务启动 */ }

  let currentDay = '';
  let currentFile: WriteStream | null = null;
  let broken = false;

  return new Writable({
    write(chunk, _enc, callback) {
      if (broken) { callback(); return; }
      try {
        const day = new Date(nowMs()).toISOString().slice(0, 10);
        if (day !== currentDay || !currentFile) {
          const prev = currentFile;
          if (prev) { prev.off('error', noop); prev.on('error', noop); prev.end(); }
          currentDay = day;
          currentFile = createWriteStream(join(dir, `game-server-${day}.jsonl`), { flags: 'a', mode: 0o600 });
          currentFile.on('error', noop);
        }
        const target = currentFile;
        if (!target) { callback(); return; }
        target.write(chunk, () => callback());
      } catch {
        callback();
      }
    },
    final(callback) {
      broken = true;
      const f = currentFile;
      currentFile = null;
      if (!f) { callback(); return; }
      f.off('error', noop);
      f.on('error', noop);
      f.end(() => callback());
    },
  });
}

function noop(): void { /* 忽略流内部迟到错误 */ }
