// 测试夹具的收尾（2026-12-18）：一条用例的临时目录和它起的子进程由同一个 after 钩子收——先结束子进程、等它们退出，再删目录。
//
// 以前是两个钩子：scratch 先登记「删目录」，processWorker 后登记「结束 worker」。node:test 的 after 钩子按登记顺序执行，
// 前面一个抛错后面的就不跑了。用例失败、worker 还活着的时候删目录会失败（worker 的工作目录在里面，Windows 上删不掉），
// 于是「结束 worker」的钩子根本没执行：拿着租约等放行文件的 worker 一直活着，测试进程被它拖着不退出，
// `node --test` 也就不结束。2026-12-18 测试服1 上的工具自测因此空占了一小时，直到受管命令 60 分钟的上限把它结束掉。
// 所以这里只登记一个钩子，顺序固定，而且不抛错。
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 同一条用例（TestContext）到现在为止起的子进程 */
const childrenOf = new WeakMap();

const alive = (children) => [...children].filter((child) => child.exitCode === null && child.signalCode === null);

/** 建一个临时目录，不登记任何钩子：调用方自己安排收尾顺序（cleanup / scratch 用的就是这一份 children） */
export async function makeScratch(base = join(tmpdir(), 'ai', '20261208', 'doc42-agent-test')) {
  await mkdir(base, { recursive: true });
  return { root: await mkdtemp(join(base, 'run-')), children: new Set() };
}

/**
 * 建这条用例自己的临时目录，并登记收尾钩子。返回 { root, children }：children 是这条用例起的子进程，
 * startWorker 会往里放；直接 spawn 出来的子进程自己 children.add(child) 也能被一起收。
 */
export async function scratch(t, options) {
  const made = await makeScratch(options?.base);
  childrenOf.set(t, made.children);
  t.after(() => cleanup(made.root, made.children));
  return made;
}

/**
 * 结束夹具起的全部子进程，等它们退出，再删临时目录。永不抛错：收尾失败只留下一个临时目录，
 * 不能让它挡住后面登记的钩子（比如恢复环境变量的那一个）。Windows 上进程刚退出时它的目录还会被占一小会儿，
 * 所以删目录带重试。
 */
export async function cleanup(root, children) {
  for (const child of alive(children)) child.kill('SIGKILL');
  await Promise.all(alive(children).map((child) => new Promise((resolve) => {
    child.once('exit', resolve);
    const timer = setTimeout(resolve, 5_000);
    timer.unref?.();
  })));
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
}

/**
 * 起一个夹具子进程：exit / error 各结算一次 done（{ code, signal }），收尾时由这条用例的 scratch 钩子结束它。
 * 没有先调 scratch 的用例退回自己登记一个「结束它」的钩子。
 */
export function startWorker(t, command, args, options) {
  const child = spawn(command, args, { stdio: 'inherit', windowsHide: true, ...options });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const children = childrenOf.get(t);
  if (children) children.add(child);
  else t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  return { child, done };
}
