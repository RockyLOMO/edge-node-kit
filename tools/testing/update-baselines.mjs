#!/usr/bin/env node
/**
 * 纯 Node 基线生成器（不启动 vitest、不跑测试套件）：
 *   node tools/testing/update-baselines.mjs <target> [--check] [--out <path>]
 *   node tools/testing/update-baselines.mjs --list
 *
 * 现行 target：
 *   dynamic-manifest  game-client/tests/dynamic-visual/manifest.json（唯一生成源 manifest-source.ts）
 *
 * --check：只核对仓库内（或 --out 指定）基线与当前源码生成结果是否一致（按 LF 统一换行比较），不写文件；
 * --out：写到指定路径而不是默认基线路径（用于测试或预览）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const toLf = (text) => String(text).replace(/\r\n/g, '\n');

export const BASELINE_TARGETS = Object.freeze({
  'dynamic-manifest': {
    relPath: 'game-client/tests/dynamic-visual/manifest.json',
    description: '60 号动态视觉用例清单（唯一生成源 game-client/tests/dynamic-visual/manifest-source.ts）',
  },
});

/** 解析 rolldown 入口（兼容 game-client/node_modules 扁平安装、根 node_modules 提升安装及 vite 嵌套布局） */
export function resolveRolldownEntry(repoRoot = REPO_ROOT) {
  const direct = join(repoRoot, 'game-client', 'node_modules', 'rolldown', 'dist', 'index.mjs');
  if (existsSync(direct)) return direct;
  for (const base of [join(repoRoot, 'game-client', 'package.json'), join(repoRoot, 'package.json')]) {
    try {
      const p = createRequire(base).resolve('rolldown');
      if (p && existsSync(p)) return p;
    } catch { /* 尝试下一解析起点 */ }
  }
  return null;
}

/** 用仓库自带的 rolldown 把 TS 生成源打包为临时 ESM 后在纯 Node 下执行，用完清理临时目录 */
async function generateDynamicManifest({ repoRoot, rolldownPath }) {
  const rolldownEntry = rolldownPath ?? resolveRolldownEntry(repoRoot);
  if (!rolldownEntry || !existsSync(rolldownEntry)) throw new Error(`找不到 rolldown（${rolldownEntry ?? 'node resolve 未命中'}），请先在 game-client 安装依赖`);
  const { rolldown } = await import(pathToFileURL(rolldownEntry).href);
  const entry = join(repoRoot, 'game-client', 'tests', 'dynamic-visual', 'manifest-source.ts');
  const tmpDir = mkdtempSync(join(tmpdir(), 'xw-update-baselines-'));
  // 各模块的 import.meta.url 若原样保留会指向临时 bundle 所在目录（如 tests/helpers.ts 用它定位 public/），
  // 这里按模块原文件路径固化，使临时 bundle 与原文件位置解析出的路径完全一致
  const preserveModuleUrls = {
    name: 'preserve-original-import-meta-url',
    transform(code, id) {
      if (id.startsWith('\0') || id.includes('/node_modules/') || !code.includes('import.meta.url')) return null;
      const cleanId = id.split('?')[0];
      const fileUrl = pathToFileURL(cleanId).href;
      return { code: code.replace(/\bimport\.meta\.url\b/g, JSON.stringify(fileUrl)), map: null };
    },
  };
  try {
    const bundle = await rolldown({
      input: entry,
      platform: 'node',
      external: [/^node:/],
      plugins: [preserveModuleUrls],
      logLevel: 'warn',
    });
    try {
      const outFile = join(tmpDir, 'manifest-source.bundle.mjs');
      await bundle.write({ file: outFile, format: 'esm', codeSplitting: false });
    } finally {
      await bundle.close();
    }
    const outFile = join(tmpDir, 'manifest-source.bundle.mjs');
    const mod = await import(pathToFileURL(outFile).href);
    const { manifest, problems } = mod.generateDynamicVisualManifest(repoRoot);
    return { content: mod.serializeCaseManifest(manifest), problems: Array.isArray(problems) ? problems : [] };
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 临时目录清理失败不掩盖生成结果 */ }
  }
}

export async function generateBaselineContent(target, { repoRoot = REPO_ROOT, rolldownPath } = {}) {
  if (target === 'dynamic-manifest') return generateDynamicManifest({ repoRoot, rolldownPath });
  throw new Error(`不支持的基线 target：${target}（用 --list 查看支持的 target）`);
}

function parseArgs(argv) {
  const opts = { target: null, check: false, out: null, list: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') opts.check = true;
    else if (a === '--list') opts.list = true;
    else if (a === '--out') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) throw new Error('--out 需要一个文件路径');
      opts.out = v;
    } else if (a.startsWith('-')) {
      throw new Error(`未知参数：${a}`);
    } else if (!opts.target) {
      opts.target = a;
    } else {
      throw new Error(`多余的参数：${a}`);
    }
  }
  return opts;
}

export async function runUpdateBaselines(argv = process.argv.slice(2), deps = {}) {
  const io = deps.io ?? { log: (m) => console.log(m), error: (m) => console.error(m) };
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    io.error(String(err?.message ?? err));
    return { code: 2 };
  }
  if (opts.list) {
    for (const [name, info] of Object.entries(BASELINE_TARGETS)) {
      io.log(`${name}\t${info.relPath}\t${info.description}`);
    }
    return { code: 0 };
  }
  if (!opts.target || !BASELINE_TARGETS[opts.target]) {
    io.error(`请指定受支持的基线 target（用 --list 查看）：${opts.target ?? '(未指定)'}`);
    return { code: 2 };
  }
  const repoRoot = deps.repoRoot ?? REPO_ROOT;
  const cwd = deps.cwd ?? process.cwd();
  const defaultPath = join(repoRoot, BASELINE_TARGETS[opts.target].relPath);
  const targetPath = opts.out ? resolve(isAbsolute(opts.out) ? opts.out : join(cwd, opts.out)) : defaultPath;
  try {
    const gen = deps.generateContent ?? generateBaselineContent;
    const { content, problems = [] } = await gen(opts.target, { repoRoot, rolldownPath: deps.rolldownPath });
    if (problems.length) {
      for (const p of problems) io.error(`[problem] ${p}`);
      return { code: 1, targetPath, problems };
    }
    if (opts.check) {
      const committed = existsSync(targetPath) ? toLf(readFileSync(targetPath, 'utf8')) : null;
      if (committed === null || committed !== toLf(content)) {
        io.error(`基线不一致或不存在：${targetPath}；在仓库根执行 node tools/testing/update-baselines.mjs ${opts.target} 重新生成`);
        return { code: 1, targetPath, match: false };
      }
      io.log(`基线一致：${targetPath}`);
      return { code: 0, targetPath, match: true };
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, content, 'utf8');
    // 写盘后自检一次文本一致
    if (toLf(readFileSync(targetPath, 'utf8')) !== toLf(content)) {
      io.error(`写盘后自检失败：${targetPath}`);
      return { code: 1, targetPath };
    }
    io.log(`已生成并自检通过：${targetPath}`);
    return { code: 0, targetPath, written: true };
  } catch (err) {
    io.error(`基线生成失败：${String(err?.stack || err?.message || err)}`);
    return { code: 1 };
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runUpdateBaselines().then((r) => { process.exitCode = r.code; }, (err) => {
    console.error(err?.stack || err);
    process.exitCode = 1;
  });
}
