#!/usr/bin/env node
/**
 * 公开 CI 镜像同步工具：把主仓测试所需源码按白名单复制到公开仓工作目录，并做严格脱敏与泄漏扫描。
 *
 * 设计原则（B1 原生公开 CI 合规底线）：
 * - 公开仓只包含公开代码自测所需文件（game-client、game-server、shared、tools、test-hub 白名单子集 + 根 lockfile/package.json/.node-version）；
 * - 绝不复制：.git、.github（重新生成唯一原生 workflow test.yml）、docs、.ai-agents、tools/xw-remote、node_modules、dist、测试报告/日志、.env*；
 * - 音频二进制不进公开 git：排除 game-client/public/assets/audio，生成只含内容哈希摘要的 .ci-audio-pack.json（packHash 变化才失效缓存），
 *   二进制通过 --audio-tar 打成 audio-pack.tar.gz 上传到公开仓自身的 GitHub Release（tag assets-audio），CI 用 GitHub 官方 actions/cache + Release CDN；
 * - 所有文本文件统一替换私服域名与内部凭据目录路径为 .invalid 占位；源码与测试做同一替换，测试内断言保持一致；
 * - 复制后对所有文件做私钥 / GitHub token / 常见密钥正则扫描，发现疑似泄露立即非零退出。
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SOURCE_ROOT = resolve(SCRIPT_DIR, '..', '..');

const TOP_DIRS = Object.freeze(['game-client', 'game-server', 'shared', 'tools', 'test-hub']);
const TOP_FILES = Object.freeze(['package.json', 'package-lock.json', '.node-version']);
// 单测显式按仓库内已提交基线逐字节比对的少量 fixture（非文档用途，测试硬断言其存在与内容）；
// 以及 test-hub/tests 下直接 import 的纯只读诊断脚本（复用同一份查询器）
const TEST_BASELINE_FIXTURES = Object.freeze([
  'docs/game/reports/plan57-entity-audit.json',
  'docs/game/reports/assets/plan55-base-geometry-gate.json',
  'docs/game/reports/PLAN-55-BASE-GEOMETRY-GATE.md',
  'docs/game/reports/PLAN-57-ENTITY-AUDIT.md',
  'scripts/diagnostics.mjs',
]);

const EXCLUDED_DIR_NAMES = new Set([
  'node_modules', '.git', 'dist', 'dist-lab', 'test-results', 'playwright-report', 'blob-report',
  '.tmp', 'coverage', '.vite', '.cache', '__pycache__', '.turbo', '.idea', '.vscode',
]);

// 目录/路径前缀（POSIX 相对路径）整体排除
const EXCLUDED_PATH_PREFIXES = [
  'tools/xw-remote',
  'game-client/public/assets/audio',
  'test-hub/runner',
];

const EXCLUDED_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db']);
const MAX_FILE_BYTES = 20 * 1024 * 1024;

const TEXT_EXTS = new Set([
  '.mjs', '.js', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.json', '.md', '.html', '.htm', '.css', '.scss',
  '.yml', '.yaml', '.txt', '.py', '.ps1', '.sh', '.svg', '.xml', '.toml', '.ini', '.cfg',
]);

// 顺序敏感：先长后短，保证子域名替换后不被父域名二次替换破坏可读性
const DOMAIN_REPLACEMENTS = [
  ['ci-dev.example.invalid', 'ci-dev.example.invalid'],
  ['ci.example.invalid', 'ci.example.invalid'],
  ['git.example.invalid', 'git.example.invalid'],
  ['example.invalid', 'example.invalid'],
  ['ci-alt.example.invalid', 'ci-alt.example.invalid'],
  ['example.invalid', 'example.invalid'],
];

const PATH_REPLACEMENTS = [
  [/D:\\\\home\\\\\.envKeys/g, '.ci-keys'],
  [/D:\\home\\\.envKeys/g, '.ci-keys'],
  [/D:\/home\/\.envKeys/g, '.ci-keys'],
  [/C:\\\\Users\\\\AnZhi/g, 'C:\\\\Users\\\\runner'],
  [/C:\/Users\/AnZhi/g, 'C:/Users/runner'],
  [/C:\\\\Users\\\\Youfan-PC/g, 'C:\\\\Users\\\\runner'],
  [/C:\/Users\/Youfan-PC/g, 'C:/Users/runner'],
  [/`\.envKeys`/g, '`.ci-keys`'],
];

const SECRET_PATTERNS = [
  { name: 'private-key-block', re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/ },
  { name: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { name: 'github-fine-grained-pat', re: /\bgithub_pat_[A-Za-z0-9_]{50,}\b/ },
  { name: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'openai-like-key', re: /\bsk-[A-Za-z0-9]{32,}\b/ },
  { name: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{15,}\b/ },
];

function toPosix(rel) {
  return rel.split(sep).join('/');
}

function shouldExcludeRel(relPosix, isDir, name) {
  if (isDir && EXCLUDED_DIR_NAMES.has(name)) return true;
  if (!isDir && EXCLUDED_FILE_NAMES.has(name)) return true;
  if (!isDir && (name === '.env' || name.startsWith('.env.')) && name !== '.env.example') return true;
  if (name.endsWith('.sqlite') || name.endsWith('.sqlite-wal') || name.endsWith('.sqlite-shm') || name.endsWith('.db') || name.endsWith('.log') || name.endsWith('.tsbuildinfo')) {
    return true;
  }
  for (const p of EXCLUDED_PATH_PREFIXES) {
    if (relPosix === p || relPosix.startsWith(`${p}/`)) return true;
  }
  return false;
}

function isTextFile(absPath, buf) {
  const base = absPath.split(/[\\/]/).pop() || '';
  if (base.startsWith('.env') || base === '.gitignore' || base === '.npmrc' || base === '.node-version') return true;
  const ext = extname(absPath).toLowerCase();
  if (ext === '.example' || ext === '.sample') return true;
  if (TEXT_EXTS.has(ext)) return true;
  if (ext) return false;
  // 无扩展名脚本：检查前 8KB 是否无 NUL 字节且主要是可打印字符
  const probe = buf.subarray(0, Math.min(buf.length, 8192));
  for (const b of probe) if (b === 0) return false;
  return true;
}

function sanitizeText(text) {
  let out = text;
  for (const [from, to] of DOMAIN_REPLACEMENTS) out = out.split(from).join(to);
  for (const [re, to] of PATH_REPLACEMENTS) out = out.replace(re, to);
  return out;
}

function walkAndCopy(srcRoot, relBase, dstRoot, stats) {
  const srcDir = relBase ? join(srcRoot, relBase) : srcRoot;
  if (relBase && lstatSync(srcDir).isFile()) {
    const relPosix = toPosix(relBase);
    if (shouldExcludeRel(relPosix, false, srcDir.split(sep).pop())) return;
    const buf = readFileSync(srcDir);
    const dstPath = join(dstRoot, relBase);
    mkdirSync(dirname(dstPath), { recursive: true });
    if (isTextFile(srcDir, buf)) {
      const original = buf.toString('utf8');
      writeFileSync(dstPath, sanitizeText(original), 'utf8');
      if (sanitizeText(original) !== original) stats.sanitizedFiles.push(relPosix);
    } else {
      writeFileSync(dstPath, buf);
    }
    stats.files.push(relPosix);
    return;
  }
  const entries = readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const relPosix = toPosix(rel);
    if (shouldExcludeRel(relPosix, entry.isDirectory(), entry.name)) {
      stats.excludedPaths.push(relPosix);
      continue;
    }
    const srcPath = join(srcDir, entry.name);
    if (entry.isSymbolicLink()) {
      // 源码树中若存在符号链接，复制其指向文件内容（若是目录链接则跳过并记录，避免指向工作区外部）
      const st = statSync(srcPath);
      if (st.isDirectory()) {
        stats.skippedSymlinkDirs.push(relPosix);
        continue;
      }
    }
    if (entry.isDirectory() || lstatSync(srcPath).isDirectory()) {
      walkAndCopy(srcRoot, rel, dstRoot, stats);
      continue;
    }
    if (!entry.isFile() && !lstatSync(srcPath).isFile()) continue;
    const st = statSync(srcPath);
    if (st.size > MAX_FILE_BYTES) throw new Error(`文件过大（>${MAX_FILE_BYTES}B），拒绝进入公开仓：${relPosix} (${st.size}B)`);
    const buf = readFileSync(srcPath);
    const dstPath = join(dstRoot, rel);
    mkdirSync(dirname(dstPath), { recursive: true });
    if (isTextFile(srcPath, buf)) {
      const original = buf.toString('utf8');
      const cleaned = sanitizeText(original);
      if (cleaned !== original) stats.sanitizedFiles.push(relPosix);
      writeFileSync(dstPath, cleaned, 'utf8');
    } else {
      writeFileSync(dstPath, buf);
    }
    stats.files.push(relPosix);
  }
}

export function computeAudioPackInfo(sourceRoot) {
  const audioDir = join(sourceRoot, 'game-client', 'public', 'assets', 'audio');
  if (!existsSync(audioDir)) throw new Error(`找不到源音频目录：${audioDir}`);
  const files = [];
  const walk = (relDir) => {
    for (const entry of readdirSync(join(audioDir, relDir), { withFileTypes: true })) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile()) {
        const full = join(audioDir, rel);
        const size = statSync(full).size;
        const sha256 = createHash('sha256').update(readFileSync(full)).digest('hex');
        files.push({ path: rel, size, sha256 });
      }
    }
  };
  walk('');
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const packHash = createHash('sha256').update(JSON.stringify(files.map((f) => [f.path, f.size, f.sha256]))).digest('hex');
  const totalBytes = files.reduce((acc, f) => acc + f.size, 0);
  return { info: { version: 1, packHash, fileCount: files.length, totalBytes }, files };
}

export function buildAudioTarball(sourceRoot, tarPath) {
  const audioDir = join(sourceRoot, 'game-client', 'public', 'assets', 'audio');
  mkdirSync(dirname(resolve(tarPath)), { recursive: true });
  const absTar = resolve(tarPath);
  if (existsSync(absTar)) rmSync(absTar);
  execFileSync('tar', ['--force-local', '-czf', absTar, '-C', audioDir, '.'], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  return { tarPath: absTar, sizeBytes: statSync(absTar).size, sha256: createHash('sha256').update(readFileSync(absTar)).digest('hex') };
}

function publicReadme(info) {
  return `# Edge Node Kit

Web game client, game server, shared domain packages and automated test suites (Vitest unit tests, Playwright end-to-end tests and Node test suites).

## CI

Native GitHub Actions workflow: [\`.github/workflows/test.yml\`](.github/workflows/test.yml).

- Trigger manually (\`workflow_dispatch\`) with \`suite\` = \`unit\`, \`playwright\`, \`game-unit\`, \`server-unit\`, \`test-hub\` or \`all\`, or push to \`main\`.
- Playwright tests use Playwright-managed Chromium (\`E2E_CHANNEL=bundled\`) and native \`--shard=i/N\` matrix sharding.
- Static audio assets are distributed out-of-band from this repository's own GitHub Release (\`assets-audio\`) and cached with \`actions/cache\` keyed by the content hash in \`.ci-audio-pack.json\` (current pack hash: \`${info.packHash.slice(0, 16)}…\`, ${info.fileCount} files, ${(info.totalBytes / 1048576).toFixed(1)} MiB).
- Each job reports per-file test results as structured log output only; no external services or secrets are required (\`permissions: contents: read\`).

## Run locally

Requires Node.js (see \`.node-version\`).

\`\`\`bash
npm ci
npm --prefix game-client ci
npm --prefix game-server ci
npx playwright install chromium

# Unit suites
npm --prefix game-client test
npm --prefix game-server test

# End-to-end (Chromium)
E2E_CHANNEL=bundled node tools/testing/command.mjs game-e2e

# Test runner self-tests
node --test --test-concurrency=4 test-hub/tests/*.test.mjs
\`\`\`
`;
}

function scanSecrets(outDir, files) {
  const findings = [];
  for (const rel of files) {
    const abs = join(outDir, rel);
    const buf = readFileSync(abs);
    const text = buf.toString('latin1');
    for (const { name, re } of SECRET_PATTERNS) {
      const m = re.exec(text);
      if (m) {
        const line = text.slice(0, m.index).split('\n').length;
        findings.push(`${rel}:${line} 命中 ${name} (${m[0].slice(0, 12)}…)`);
      }
    }
    // 确保替换后的文本里不再残留私服域名
    if (/f-li\.cn|1gh\.net/.test(text)) {
      const line = text.slice(0, text.search(/f-li\.cn|1gh\.net/)).split('\n').length;
      findings.push(`${rel}:${line} 仍残留私服域名 example.invalid/example.invalid`);
    }
  }
  return findings;
}

export function buildPublicMirror({ sourceRoot = DEFAULT_SOURCE_ROOT, outDir, intoExistingGitDir = false, audioInfo = null }) {
  if (!outDir || !isAbsolute(resolve(outDir))) throw new Error('outDir must be an absolute path');
  outDir = resolve(outDir);
  if (outDir === resolve(sourceRoot) || outDir.startsWith(resolve(sourceRoot) + sep)) {
    throw new Error('outDir 必须在源仓库之外，避免递归拷贝');
  }
  if (intoExistingGitDir) {
    if (!existsSync(join(outDir, '.git'))) throw new Error(`--into-git 目标不是 git 仓库（缺 .git）：${outDir}`);
    for (const name of readdirSync(outDir)) {
      if (name === '.git') continue;
      const p = join(outDir, name);
      try { if (lstatSync(p).isSymbolicLink()) rmSync(p, { force: true }); else rmSync(p, { recursive: true, force: true }); } catch {}
    }
  } else {
    if (existsSync(outDir)) rmSync(outDir, { recursive: true, force: true });
  }
  mkdirSync(outDir, { recursive: true });

  const stats = { files: [], excludedPaths: [], sanitizedFiles: [], skippedSymlinkDirs: [] };
  for (const dir of TOP_DIRS) walkAndCopy(sourceRoot, dir, outDir, stats);
  for (const f of [...TOP_FILES, ...TEST_BASELINE_FIXTURES]) {
    const src = join(sourceRoot, f);
    if (!existsSync(src)) throw new Error(`缺少必需文件 ${f}`);
    walkAndCopy(sourceRoot, f, outDir, stats);
  }

  // 根 .gitignore（脱敏后使用）
  const giSrc = join(sourceRoot, '.gitignore');
  const giBody = existsSync(giSrc) ? sanitizeText(readFileSync(giSrc, 'utf8')) : 'node_modules/\ndist/\n';
  writeFileSync(join(outDir, '.gitignore'), giBody, 'utf8');
  stats.files.push('.gitignore');

  // 音频包内容摘要（不含二进制本身）；服务端按 git 对象树预算 packHash 时可传入 audioInfo 复用
  const info = audioInfo && typeof audioInfo === 'object' && typeof audioInfo.packHash === 'string'
    ? { version: audioInfo.version ?? 1, packHash: audioInfo.packHash, fileCount: Number(audioInfo.fileCount) || 0, totalBytes: Number(audioInfo.totalBytes) || 0 }
    : computeAudioPackInfo(sourceRoot).info;
  writeFileSync(join(outDir, '.ci-audio-pack.json'), JSON.stringify(info, null, 2) + '\n', 'utf8');
  stats.files.push('.ci-audio-pack.json');

  // 唯一原生 CI workflow：从主仓 test-hub/runner/test.yml 原样复制（模板本身不含私服域名）
  mkdirSync(join(outDir, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(outDir, '.github', 'workflows', 'test.yml'), readFileSync(join(sourceRoot, 'test-hub', 'runner', 'test.yml'), 'utf8'), 'utf8');
  stats.files.push('.github/workflows/test.yml');

  writeFileSync(join(outDir, 'README.md'), publicReadme(info), 'utf8');
  stats.files.push('README.md');

  const findings = scanSecrets(outDir, stats.files);
  if (findings.length) {
    throw new Error(`公开镜像安全扫描未通过（${findings.length} 处）：\n${findings.slice(0, 30).join('\n')}`);
  }

  return { outDir, ...stats, audio: info, fileCount: stats.files.length };
}

function parseCliArgs(argv) {
  const opts = { sourceRoot: DEFAULT_SOURCE_ROOT, outDir: '', audioTar: '', sourceManifest: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--into-git') { opts.outDir = argv[++i]; opts.intoGit = true; continue; }
    if (a === '--out') opts.outDir = argv[++i];
    else if (a === '--source') opts.sourceRoot = resolve(argv[++i]);
    else if (a === '--audio-tar') opts.audioTar = argv[++i];
    else if (a === '--summary') opts.summaryPath = argv[++i];
    else throw new Error(`未知参数：${a}`);
  }
  if (!opts.outDir) throw new Error('用法：node sync-public-mirror.mjs --out <绝对目录> [--audio-tar <tar.gz 路径>]');
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const res = buildPublicMirror({ sourceRoot: opts.sourceRoot, outDir: opts.outDir, intoExistingGitDir: Boolean(opts.intoGit) });
    let audioTar = null;
    if (opts.audioTar) audioTar = buildAudioTarball(opts.sourceRoot, opts.audioTar);
    const summary = {
      ok: true, outDir: res.outDir, fileCount: res.fileCount,
      sanitizedCount: res.sanitizedFiles.length, skippedSymlinkDirs: res.skippedSymlinkDirs,
      audio: res.audio, audioTar,
    };
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    if (opts.summaryPath) writeFileSync(opts.summaryPath, JSON.stringify(summary, null, 2) + '\n', 'utf8');
  } catch (error) {
    process.stderr.write(String(error?.message || error) + '\n');
    process.exitCode = 1;
  }
}
