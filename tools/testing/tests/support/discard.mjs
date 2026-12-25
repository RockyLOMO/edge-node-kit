// 测试收尾时删掉夹具目录：删不掉也不抛错（2026-12-21）。
//
// after 钩子里抛错会把这条用例判成没过。gj-pc 上装着终端安全软件，刚提交过的 git 仓库在测试进程退出之前删不掉（rmSync 报 EPERM）：
// 2026-12-21 那一轮工具自检里 21 条用例断言都过了，是收尾钩子把它们判成没过的，那一台整段没算数，由别的机器补跑。
// 实测这类目录在进程退出后马上就能删。所以这里只管尽力删：先带几次重试（别的机器上杀毒软件短暂占着新文件时用得上），
// 还删不掉就留着，跟当天的临时目录一起清。用例正文里故意删目录、再断言「目录没了」的步骤不用它——那里删不掉就该报错。
import { rmSync } from 'node:fs';

/** 尽力删掉这几个目录；删不掉的不抛错 */
export function discard(...paths) {
  for (const path of paths.flat()) {
    if (!path) continue;
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // 留给临时目录的清理
    }
  }
}
