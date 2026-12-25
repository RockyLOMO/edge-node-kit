import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './git.mjs';

/**
 * 构建产物的缓存（44 号 §6.1，V1.1）。
 *
 * `game-build` 是 tsc → vite build → build-sw → 动作实验室宿主（dist-lab）四步。tsconfig 把 tests/ 也算进去，
 * 所以改一个测试文件 tsc 必须重跑，但 vite 的产物、sw.js 和 dist-lab 一个字节都不会变。这里给「vite build + build-sw + game-lab-build」
 * 这一半单独记一把键：输入都没变、而且现有 dist 与 dist-lab 就是上次按这些输入构建出来的，就跳过这三步，只跑 tsc。
 *
 * 两个条件缺一不可，都按内容核对，不看时间戳：
 * - 缓存键：输入在仓库里的内容（用 Git 的 tree id）。输入路径在工作区里有没提交的改动时不算键，老老实实重建。
 * - 产物指纹：dist 和 dist-lab 里每个文件（dist 的音频除外）的路径和内容。有人手动重新构建过（比如公开构建）、
 *   任一产物被动过或不存在，指纹就对不上，一样重建。
 *
 * 类型检查不在缓存里：每次都真跑。构建命中也不等于测试通过，测试照常执行。
 * 验证 runner 的 game-build 阶段和直接 `command.mjs game-e2e` 共用同一个执行入口，不另记第二套缓存。
 */

/**
 * vite build、build-sw 和 game-lab-build 的输入里在仓库里的那部分。故意不含 tests/：改测试不影响构建产物。
 * 唯一的例外是 game-client/tests/e2e/lab：那是动作实验室测试宿主（60 号 §6）的入口，game-build 的最后一步按 vite.lab.config.ts
 * 把它单独构建进 game-client/dist-lab，而缓存命中会跳过这一步（runner.mjs 和 command.mjs 都从这一步起跳过）。
 * 这两处改了键必须变，不然只改实验室的提交会拿旧的 dist-lab 去跑新的宿主。
 */
export const BUILD_INPUTS = [
  'game-client/src', 'game-client/public', 'shared', 'tools', 'game-client/scripts', 'game-client/index.html', 'game-client/vite.config.ts', 'game-client/vite.lab.config.ts', 'game-client/tsconfig.json',
  'game-client/package.json', 'package.json', 'package-lock.json', 'game-client/package-lock.json', 'game-client/tests/e2e/lab',
];
/** 记录放在 dist 里，跟着产物走：dist 被清了记录也就没了，不会拿旧记录去认一份新 dist */
export const BUILD_KEY_FILE = '.build-key.json';

/** game-build 的两份产物：游戏本体 dist 和动作实验室宿主 dist-lab。两个都必须存在且指纹匹配才算命中 */
export function buildOutputs(root) {
  return [join(root, 'game-client', 'dist'), join(root, 'game-client', 'dist-lab')];
}

/** 仓库之外会影响构建产物的因素：Node 大版本和构建模式（和 runner 原有规则一致） */
export function buildCacheExtra(env = process.env) {
  return { node: process.versions.node.split('.')[0], mode: env.VITE_PUBLIC_BUILD ?? '' };
}

function isDirectory(path) {
  try {
    // lstat：产物路径必须是仓库里真实的目录，不跟随指向外部的符号链接
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** dist 里要算进产物指纹的文件：除了 assets/audio（那是 public 里音频的原样拷贝，已经在输入里）和记录本身 */
export function builtFiles(dist, prefix = '') {
  const out = [];
  let entries;
  try {
    entries = readdirSync(join(dist, prefix), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (rel === 'assets/audio') continue; // 目录或符号链接/junction 形态都不进指纹，绝不 readFileSync 目录
    if (entry.isDirectory()) {
      out.push(...builtFiles(dist, rel));
    } else if (rel !== BUILD_KEY_FILE) out.push(rel);
  }
  return out.sort();
}

/** 构建产物的指纹：dist 里每个文件（音频除外）的路径 + 内容 */
export function builtArtifact(dist) {
  const hash = createHash('sha256');
  for (const rel of builtFiles(dist)) {
    hash.update(rel).update('\0');
    hash.update(createHash('sha256').update(readFileSync(join(dist, rel))).digest());
  }
  return hash.digest('hex');
}

/**
 * 一组构建产物的合成指纹：每个目录都必须存在（缺一份就是 null，不能命中），顺序由调用方固定。
 * 只有一份时保持 builtArtifact 的原结果，兼容只校验单个 dist 的调用。
 */
export function builtOutputsArtifact(outputs) {
  if (!Array.isArray(outputs) || !outputs.length || !outputs.every(isDirectory)) return null;
  if (outputs.length === 1) return builtArtifact(outputs[0]);
  const hash = createHash('sha256');
  for (const output of outputs) {
    hash.update(builtArtifact(output));
  }
  return hash.digest('hex');
}

/**
 * 构建产物的缓存键。输入路径在工作区里有没提交的改动时返回 null（没有可信的内容可算）。
 * extra 是仓库之外会影响产物的因素：Node 版本、构建模式这类。
 */
export function buildKey(root, extra = {}) {
  if (git(root, ['status', '--porcelain=v1', '--untracked-files=all', '--', ...BUILD_INPUTS]).trim()) return null;
  // Resolve every selected tree/blob in one Git process (especially important on AV-scanned hosts).
  const trees = git(root, ['ls-tree', '-z', 'HEAD', '--', ...BUILD_INPUTS]);
  return createHash('sha256').update(JSON.stringify({ trees, extra })).digest('hex');
}

export function readBuildRecord(dist) {
  try {
    const record = JSON.parse(readFileSync(join(dist, BUILD_KEY_FILE), 'utf8'));
    return typeof record.key === 'string' && typeof record.artifact === 'string' ? record : null;
  } catch {
    return null;
  }
}

export function writeBuildRecord(dist, record) {
  const file = join(dist, BUILD_KEY_FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify(record));
  renameSync(`${file}.tmp`, file);
}

/** 清掉旧的构建成功标记：开始重建前调用，失败也不能留下上一次的记录 */
export function clearBuildRecord(dist) {
  if (!isDirectory(dist)) return;
  for (const name of [BUILD_KEY_FILE, `${BUILD_KEY_FILE}.tmp`]) {
    try {
      rmSync(join(dist, name), { force: true });
    } catch {
      // 删不掉只影响下一次能否命中；本轮重建成功会原子覆盖，失败则不能信任旧标记
    }
  }
}

/**
 * 现有的 dist 以及同一流程的其它产物能不能直接用：能就返回它的记录，不能返回 null。
 * outputs 缺省只核对 dist；game-build 传 [dist, dist-lab]，任一份不存在或内容对不上都不认。
 */
export function buildCacheHit(root, dist, extra, outputs = [dist]) {
  return lookupBuild(buildKey(root, extra), dist, outputs);
}

function lookupBuild(key, dist, outputs) {
  if (!key) return null;
  const list = Array.isArray(outputs) ? outputs : [dist];
  const targets = [dist, ...new Set(list.filter((output) => output !== dist))];
  if (!targets.every(isDirectory)) return null;
  const record = readBuildRecord(dist);
  if (!record || record.key !== key) return null;
  const artifact = builtOutputsArtifact(targets);
  if (!artifact || record.artifact !== artifact) return null;
  return record;
}

/**
 * 真正执行 game-build 的步骤并复用构建缓存（runner.mjs 的 game-build 阶段和 command.mjs 的 game-e2e 入口共用）。
 * - 第 0 步（tsc）每次都真跑；通过后才核对缓存。
 * - 命中只跳过其后的 vite / sw / lab，经 skipStep 记账，不改输入和测试执行。
 * - 没命中先清掉旧记录再重建；全部步骤成功且输入干净（有可信的键）才写新记录。
 */
export async function runBuildStepsWithCache({
  root, env = process.env, steps, runStep, skipStep, inform, label = 'game-build',
}) {
  if (!Array.isArray(steps) || steps.length < 2) throw new Error('Cached build needs at least two steps');
  if (typeof runStep !== 'function') throw new Error('runBuildStepsWithCache needs a runStep function');
  const outputs = buildOutputs(root);
  const dist = outputs[0];
  const extra = buildCacheExtra(env);
  let code = await runStep(steps[0], 0);
  if (code) return { code, reused: null };
  const before = buildKey(root, extra);
  const reused = lookupBuild(before, dist, outputs);
  if (reused) {
    for (let index = 1; index < steps.length; index++) await skipStep?.(steps[index], index, reused);
    inform?.(`${label}: vite build, sw.js and lab reused from the build at ${reused.builtAt} (the inputs have not changed)`);
    return { code: 0, reused };
  }
  clearBuildRecord(dist);
  for (let index = 1; index < steps.length; index++) {
    code = await runStep(steps[index], index);
    if (code) return { code, reused: null };
  }
  try {
    const key = before && buildKey(root, extra);
    const artifact = key && key === before ? builtOutputsArtifact(outputs) : null;
    if (key && artifact) {
      writeBuildRecord(dist, {
        key, artifact, builtAt: new Date().toISOString(),
        head: git(root, ['rev-parse', '--short', 'HEAD']).trim(),
      });
    }
  } catch {
    // 记不上只影响下一次能不能命中，不影响这一轮已经完成的构建
  }
  return { code: 0, reused: null };
}
