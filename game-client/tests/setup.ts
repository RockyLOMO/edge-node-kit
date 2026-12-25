import 'fake-indexeddb/auto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 临时目录兜底：系统临时目录（TEMP / TMP）不可写时，单测里凡是走 os.tmpdir() 的代码
 * （60 号 runner 的 resolveOutDir、任何 mkdtemp / 缓存目录）都会直接失败。
 * 这里只做一件事：系统临时目录不可写时，把 TEMP / TMP / TMPDIR 指到工程内的 game-client/.tmp（已在 .gitignore 里）。
 * 系统临时目录可写时（2026-12-16 起本机 T:\TEMP 可正常读写删）本文件等于没写，不改任何测试语义。
 */
function writable(dir: string): boolean {
  let probe: string;
  try {
    probe = mkdtempSync(join(dir, 'xiaowang-tmp-probe-'));
  } catch {
    return false;
  }
  try {
    writeFileSync(join(probe, 'probe'), 'ok');
    return true;
  } catch {
    return false;
  } finally {
    // 清理只是顺手：清理失败不代表这个目录不能写，所以不把它算进判定里。
    try {
      rmSync(probe, { recursive: true, force: true });
    } catch {
      /* 忽略：探针目录留在 .tmp 里，由 .gitignore 收着 */
    }
  }
}

function ensureWritableTempDir(): void {
  const ambient = tmpdir();
  if (writable(ambient)) return;
  const fallback = resolve(dirname(fileURLToPath(import.meta.url)), '..', '.tmp');
  try {
    mkdirSync(fallback, { recursive: true });
  } catch {
    return; // 兜不住就保持原样：让失败在真正用到临时目录的地方报出来，不在这里假装成功
  }
  if (!writable(fallback)) return;
  process.env.TEMP = fallback;
  process.env.TMP = fallback;
  process.env.TMPDIR = fallback;
}

ensureWritableTempDir();
