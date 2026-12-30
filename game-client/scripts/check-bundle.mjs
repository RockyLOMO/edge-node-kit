// 57 号 §7 / H-08：生产构建产物不得包含开发调试图层（?collisionDebug=1 的动态模块必须被 DEV 门 tree-shake 掉）。
// 用法：在 game-client/ 构建后运行 `node scripts/check-bundle.mjs`（或 `npm run bundle:check`）。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const gameDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const distDir = resolve(process.argv[2] ?? join(gameDir, 'dist'));
const MARKERS = [
  'xw-collision-debug',
  'data-collision-debug-panel',
  'collisionDebug=1',
  'Collision debug · 57 M5',
  // 54 号 / H-12：Motion Lab 只属于 lab 构建，生产包不得包含入口或模块
  'mountMotionLab',
  'motionLab=1',
  'Motion Lab ·',
  // 2026-12-30：彻底清理 Pixi 与 fast-check 后，生产包禁止混入未批准图形/属性测试库
  'pixi.js',
  'PIXI_VERSION',
  'fast-check',
];

function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(js|mjs|html|css)$/.test(name)) out.push(full);
  }
  return out;
}

const files = walk(distDir);
if (files.length === 0) {
  console.error(`bundle check: no files under ${distDir} (run npm run build first)`);
  process.exit(1);
}
const findings = [];
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  for (const marker of MARKERS) {
    if (text.includes(marker)) findings.push(`${relative(gameDir, file)}: ${marker}`);
  }
}
if (findings.length > 0) {
  console.error('bundle check: development/debug code leaked into production build:');
  for (const line of findings) console.error(`  ${line}`);
  process.exit(1);
}
console.log(`bundle check: OK (${files.length} files scanned, no dev/debug markers in ${relative(gameDir, distDir) || distDir})`);
