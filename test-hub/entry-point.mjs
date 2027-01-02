/**
 * TestHub 统一「当前模块是否作为主入口脚本直接运行」判定（唯一实现，禁止各入口各写字符串比较）。
 *
 * 背景：Node ESM 的 import.meta.url 是解析过符号链接/junction 后的真实路径，而 process.argv[1] 保留命令行原文；
 * 当安装目录位于软链接下（如 Windows 物理机 D:\.runtime -> E:\.runtime）或盘符大小写不同（d:\ vs D:\）时，
 * 直接比较字符串会误判为「非主入口」，导致 agent.mjs / cli.mjs 静默退出码 0 或自更新被静默关闭。
 *
 * 规则：先比 resolve 后的绝对路径（win32 忽略大小写），不等再用 realpathSync 穿透符号链接后比较；
 * 路径不存在或解析失败安全回退为 false（不抛异常）。
 */
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function isMainModuleEntry(moduleUrl, entry = process.argv[1]) {
  if (typeof moduleUrl !== 'string' || !moduleUrl || typeof entry !== 'string' || !entry.trim()) return false;
  try {
    const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const selfAbs = norm(resolve(fileURLToPath(moduleUrl)));
    const entryAbs = norm(resolve(entry));
    if (selfAbs === entryAbs) return true;
    return norm(realpathSync(selfAbs)) === norm(realpathSync(entryAbs));
  } catch {
    return false;
  }
}
