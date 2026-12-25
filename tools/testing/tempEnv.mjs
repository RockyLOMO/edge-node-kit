/**
 * 官方测试入口的临时目录归一化。
 *
 * 系统临时目录（os.tmpdir()，Windows 上是 TEMP/TMP）不可写时：
 * 1. 任何走 os.tmpdir() 的代码（60 号 runner 的 resolveOutDir、mkdtemp、缓存目录）会直接失败；
 * 2. 测试自己清理临时目录的 rmSync 也会失败。
 *
 * 必须在**派生进程之前**改环境变量，子进程启动时才会拿到可写的临时目录。
 * 所以这里只做一件事——系统临时目录不可写时，把 TEMP / TMP / TMPDIR 指到仓库内的 <root>/.tmp（已在 .gitignore 里）。
 * 系统临时目录可写时（2026-12-16 起本机 T:\TEMP 可正常读写删），本函数不改任何环境变量，直接返回 null。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** 这个目录能不能真的建子目录并写文件（清理失败不算：某些沙箱会拦下 rmSync） */
function writable(dir) {
  let probe;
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
    try {
      rmSync(probe, { recursive: true, force: true });
    } catch {
      /* 忽略：探针目录留在 .tmp 里，由 .gitignore 收着 */
    }
  }
}

/**
 * @param {string} root 仓库根（git rev-parse --show-toplevel）
 * @returns {string | null} 改成了哪个目录；没改（系统临时目录本来就可写，或兜不住）返回 null
 */
export function normalizeTempEnv(root) {
  const ambient = tmpdir();
  if (writable(ambient)) return null;
  const fallback = resolve(root, '.tmp');
  try {
    mkdirSync(fallback, { recursive: true });
  } catch {
    return null; // 兜不住就保持原样：让失败在真正用到临时目录的地方报出来
  }
  if (!writable(fallback)) return null;

  process.env.TEMP = fallback;
  process.env.TMP = fallback;
  process.env.TMPDIR = fallback;
  return fallback;
}
