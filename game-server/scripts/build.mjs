// game-server 构建入口：tsc 编译后把 shared 里的纯 .mjs 运行时共享模块复制到 dist/shared，
// 保证 dist/game-server/src/** 里的相对 import 在打包发布（只含 game-server/dist）后仍能解析。
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = fileURLToPath(new URL('..', import.meta.url));
const tscBin = join(pkgDir, 'node_modules', 'typescript', 'bin', 'tsc');

execFileSync(process.execPath, [tscBin, '-p', 'tsconfig.build.json'], { cwd: pkgDir, stdio: 'inherit' });

const runtimeMjs = ['shared/gm/client-error-core.mjs'];
for (const rel of runtimeMjs) {
  const from = join(pkgDir, '..', ...rel.split('/'));
  const to = join(pkgDir, 'dist', ...rel.split('/'));
  if (!existsSync(from)) throw new Error(`missing shared runtime module: ${from}`);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}

// 守护编译产物里对共享运行时模块的引用确实能落到 dist 内已复制的文件
const builtEntry = join(pkgDir, 'dist', 'game-server', 'src', 'gm', 'clientError.js');
if (!existsSync(builtEntry)) throw new Error('missing compiled dist entry for clientError.js');
const emitted = readFileSync(builtEntry, 'utf8');
const m = /from\s+['"]([^'"]*client-error-core\.mjs)['"]/.exec(emitted);
if (!m) throw new Error('compiled clientError.js does not import client-error-core.mjs');
const resolved = join(dirname(builtEntry), m[1]);
if (!existsSync(resolved)) throw new Error(`compiled import target missing after build: ${resolved}`);
