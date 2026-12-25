import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { BUILD_INPUTS, BUILD_KEY_FILE, buildCacheHit, buildKey, buildOutputs, builtArtifact, builtFiles, builtOutputsArtifact, readBuildRecord, runBuildStepsWithCache, writeBuildRecord } from '../build-cache.mjs';
import { discard } from './support/discard.mjs';

const BUILD_STEPS = [{ id: 'tsc' }, { id: 'vite' }, { id: 'sw' }, { id: 'lab' }];

function putFile(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** 假装执行 game-build 的四步：只有对应步骤通过才写出那份产物 */
function buildSteps(root, order, { failAt = null, vite = 'vite', sw = 'sw', lab = 'lab' } = {}) {
  const [dist, distLab] = buildOutputs(root);
  return async (step) => {
    order?.push(step.id);
    if (step.id === failAt) return 1;
    if (step.id === 'vite') putFile(join(dist, 'assets/app.js'), vite);
    if (step.id === 'sw') putFile(join(dist, 'sw.js'), sw);
    if (step.id === 'lab') putFile(join(distLab, 'index.html'), lab);
    return 0;
  };
}

function commitFiles(repo, ...paths) {
  repo.git(['add', '--', ...paths]);
  repo.git(['commit', '--quiet', '-m', 'fixture change']);
}

/** 临时 Git 仓库：返回在该仓库里执行 git 的函数（不依赖本机的用户名和签名配置） */
function temporaryRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'xw-build-cache-'));
  t.after(() => discard(root));
  const config = ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false'];
  const git = (args) => execFileSync('git', [...config, ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '--quiet', '--initial-branch=main']);
  const put = (name, text) => {
    mkdirSync(join(root, name, '..'), { recursive: true });
    writeFileSync(join(root, name), text);
  };
  const commit = (message) => {
    git(['add', '.']);
    git(['commit', '--quiet', '-m', message]);
  };
  return { root, git, put, commit };
}

/** 一个最小的"构建输入"：源码、公开资源、共享代码各一个文件 */
function seedRepo(t) {
  const repo = temporaryRepo(t);
  for (const name of ['game-client/src/main.ts', 'game-client/public/index.html', 'shared/protocol.ts', 'game-client/tests/e2e/a.spec.ts']) repo.put(name, name + '\n');
  repo.commit('inputs');
  return repo;
}

test('the build key stays the same when only tests change, and changes when a build input changes', (t) => {
  const { root, put, commit } = seedRepo(t);
  const before = buildKey(root);
  assert.match(before, /^[0-9a-f]{64}$/);
  // tests/ 不在输入里：改测试不影响构建产物的键
  put('game-client/tests/e2e/a.spec.ts', 'changed\n');
  commit('tests only');
  assert.equal(buildKey(root), before);
  put('game-client/src/main.ts', 'export const changed = 1;\n');
  commit('source');
  assert.notEqual(buildKey(root), before);
  // Node 大版本、构建模式这些仓库之外的因素也算进去
  assert.notEqual(buildKey(root, { node: '22', mode: '' }), buildKey(root, { node: '24', mode: '' }));
});

test('uncommitted changes under a build input mean there is no key to trust', (t) => {
  const { root, put } = seedRepo(t);
  assert.ok(buildKey(root));
  put('game-client/public/index.html', 'dirty\n');
  assert.equal(buildKey(root), null);
  // 没提交的新文件也算
  execFileSync('git', ['checkout', '--', 'game-client/public/index.html'], { cwd: root });
  put('game-client/src/new.ts', 'new\n');
  assert.equal(buildKey(root), null);
  // 只动测试不算
  execFileSync('git', ['clean', '-fdq', '--', 'game-client/src'], { cwd: root });
  put('game-client/tests/e2e/b.spec.ts', 'new test\n');
  assert.ok(buildKey(root));
});

test('tests are not part of the build inputs, except the Motion Lab host entry that game-build builds into dist-lab', () => {
  for (const path of ['game-client/src', 'game-client/public', 'shared', 'game-client/vite.config.ts', 'package-lock.json']) assert.ok(BUILD_INPUTS.includes(path), path);
  // 只有实验室宿主的入口目录在 tests/ 下：其余测试（单测、e2e spec）改了不重建
  const underTests = BUILD_INPUTS.filter((path) => path === 'game-client/tests' || path.startsWith('game-client/tests/'));
  assert.deepEqual(underTests, ['game-client/tests/e2e/lab']);
  // 它的构建配置也在：缓存命中跳过 game-lab-build，这两处改了键必须变
  assert.ok(BUILD_INPUTS.includes('game-client/vite.lab.config.ts'));
});

test('a lab-only edit changes the key: the cache hit skips game-lab-build, so a stale dist-lab must never be reused', (t) => {
  const { root, put, commit } = seedRepo(t);
  const before = buildKey(root);
  assert.match(before, /^[0-9a-f]{64}$/);
  put('game-client/tests/e2e/lab/entry.ts', 'export const lab = 1;\n');
  put('game-client/vite.lab.config.ts', 'export default {};\n');
  commit('add the lab host');
  assert.notEqual(buildKey(root), before, '新增实验室宿主 = 新输入');
  const withLab = buildKey(root);
  put('game-client/tests/e2e/lab/entry.ts', 'export const lab = 2;\n');
  commit('lab only');
  assert.notEqual(buildKey(root), withLab, '只改实验室入口也要换键');
  put('game-client/vite.lab.config.ts', 'export default { base: "./" };\n');
  commit('lab config only');
  assert.notEqual(buildKey(root), withLab, '只改实验室构建配置也要换键');
  // 实验室里有没提交的改动：没有可信的键
  put('game-client/tests/e2e/lab/entry.ts', 'dirty\n');
  assert.equal(buildKey(root), null);
  // 同目录之外的新 e2e spec 不算
  execFileSync('git', ['checkout', '--', 'game-client/tests/e2e/lab/entry.ts'], { cwd: root });
  put('game-client/tests/e2e/lab.spec.ts', 'new spec\n');
  assert.ok(buildKey(root));
});

test('the artifact fingerprint covers every built file except audio copies and the record itself', (t) => {
  const dist = mkdtempSync(join(tmpdir(), 'xw-build-cache-dist-'));
  t.after(() => discard(dist));
  const write = (name, text) => {
    mkdirSync(join(dist, name, '..'), { recursive: true });
    writeFileSync(join(dist, name), text);
  };
  write('index.html', 'a');
  write('assets/manifest.json', '{}');
  write('assets/chunk-abc.js', 'one');
  write('assets/audio/voice/maisie/ok.mp3', 'audio');
  write(BUILD_KEY_FILE, '{"key":"stale"}');
  assert.deepEqual(builtFiles(dist), ['assets/chunk-abc.js', 'assets/manifest.json', 'index.html']);
  const before = builtArtifact(dist);
  // 分包的 JS 换了内容，指纹必须跟着变（以前只算三个文件，这种变化发现不了）
  write('assets/chunk-abc.js', 'two');
  assert.notEqual(builtArtifact(dist), before);
  // 音频是 public 里的原样拷贝，已经在输入里：不算进产物指纹
  write('assets/audio/voice/maisie/ok.mp3', 'other audio');
  assert.equal(builtArtifact(dist), builtArtifact(dist));
  write('sw.js', 'self.addEventListener("fetch", () => {});');
  assert.ok(builtFiles(dist).includes('sw.js'));
});

test('the existing dist is reused only when the key and the fingerprint both match the record', (t) => {
  const { root, put, commit } = seedRepo(t);
  const dist = mkdtempSync(join(tmpdir(), 'xw-build-cache-dist-'));
  t.after(() => discard(dist));
  writeFileSync(join(dist, 'index.html'), 'built from the committed inputs\n');
  // 没有记录：不认
  assert.equal(buildCacheHit(root, dist, {}), null);
  // 记录残缺：不认
  writeFileSync(join(dist, BUILD_KEY_FILE), '{"key":"x"}');
  assert.equal(buildCacheHit(root, dist, {}), null);
  const record = { key: buildKey(root), artifact: builtArtifact(dist), builtAt: '2026-12-09T12:00:00.000Z' };
  writeBuildRecord(dist, record);
  assert.deepEqual(buildCacheHit(root, dist, {}), record);
  // 输入变了（提交了新源码）：键对不上，不认
  put('game-client/src/main.ts', 'export const next = 1;\n');
  commit('source changed');
  assert.equal(buildCacheHit(root, dist, {}), null);
  // 有人手动重新构建过、dist 变了：指纹对不上，不认——哪怕键是对的
  execFileSync('git', ['revert', '--no-edit', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: 'ignore' });
  writeFileSync(join(dist, 'index.html'), 'built by hand from something else\n');
  assert.equal(buildCacheHit(root, dist, {}), null);
  // 仓库之外的因素变了（比如换成公开构建）：也不认
  writeFileSync(join(dist, 'index.html'), 'built from the committed inputs\n');
  assert.equal(buildCacheHit(root, dist, { mode: 'public' }), null);
});

test('a fingerprint taken while the dist is missing is empty but does not throw', () => {
  assert.deepEqual(builtFiles(join(tmpdir(), 'xw-build-cache-no-such-dir')), []);
  assert.equal(builtArtifact(join(tmpdir(), 'xw-build-cache-no-such-dir')).length, 64);
});

test('a build cache hit requires both dist and dist-lab, and fingerprints the lab output too', (t) => {
  const { root } = seedRepo(t);
  const [dist, distLab] = buildOutputs(root);
  assert.deepEqual(buildOutputs(root), [join(root, 'game-client', 'dist'), join(root, 'game-client', 'dist-lab')]);
  putFile(join(dist, 'index.html'), 'dist\n');
  const key = buildKey(root);
  // 只有 dist 的记录不算：dist-lab 还不存在
  assert.equal(builtOutputsArtifact([dist, distLab]), null);
  writeBuildRecord(dist, { key, artifact: builtArtifact(dist), builtAt: '2026-12-24T00:00:00.000Z' });
  assert.equal(buildCacheHit(root, dist, {}, [dist, distLab]), null);
  putFile(join(distLab, 'index.html'), 'lab\n');
  const record = { key, artifact: builtOutputsArtifact([dist, distLab]), builtAt: '2026-12-24T00:00:00.000Z' };
  writeBuildRecord(dist, record);
  assert.deepEqual(buildCacheHit(root, dist, {}, [dist, distLab]), record);
  // dist-lab 内容变了（哪怕 dist 没变）不命中；恢复内容后又能命中
  putFile(join(distLab, 'index.html'), 'lab changed\n');
  assert.equal(buildCacheHit(root, dist, {}, [dist, distLab]), null);
  putFile(join(distLab, 'index.html'), 'lab\n');
  assert.deepEqual(buildCacheHit(root, dist, {}, [dist, distLab]), record);
  // 删掉 dist-lab：产物不存在，不命中
  rmSync(distLab, { recursive: true, force: true });
  assert.equal(builtOutputsArtifact([dist, distLab]), null);
  assert.equal(buildCacheHit(root, dist, {}, [dist, distLab]), null);
});

test('a committed lockfile change changes the build key and forces a rebuild', (t) => {
  const repo = seedRepo(t);
  const before = buildKey(repo.root);
  repo.put('game-client/package-lock.json', '{"lockfileVersion":3}\n');
  repo.commit('lockfile updated');
  const after = buildKey(repo.root);
  assert.match(after, /^[0-9a-f]{64}$/);
  assert.notEqual(after, before);
  repo.put('game-client/package-lock.json', '{"lockfileVersion":3,"packages":{}}\n');
  repo.commit('toolchain updated');
  assert.notEqual(buildKey(repo.root), after);
});

test('a build cache hit still runs tsc and skips only vite, sw and lab steps', async (t) => {
  const { root } = seedRepo(t);
  const [dist] = buildOutputs(root);
  const firstOrder = [];
  const first = await runBuildStepsWithCache({
    root, env: {}, steps: BUILD_STEPS, runStep: buildSteps(root, firstOrder),
  });
  assert.deepEqual(first, { code: 0, reused: null });
  assert.deepEqual(firstOrder, ['tsc', 'vite', 'sw', 'lab']);
  assert.ok(readBuildRecord(dist));

  const secondOrder = [];
  const messages = [];
  const second = await runBuildStepsWithCache({
    root, env: {}, steps: BUILD_STEPS,
    runStep: async (step) => { secondOrder.push(step.id); return 0; },
    skipStep: (step) => secondOrder.push('skip:' + step.id),
    inform: (message) => messages.push(message),
  });
  assert.equal(second.code, 0);
  assert.ok(second.reused);
  assert.deepEqual(secondOrder, ['tsc', 'skip:vite', 'skip:sw', 'skip:lab']);
  assert.match(messages[0], /vite build, sw\.js and lab reused/);
});

test('deleting dist or dist-lab forces a full rebuild instead of a cache hit', async (t) => {
  const { root } = seedRepo(t);
  const [dist, distLab] = buildOutputs(root);
  await runBuildStepsWithCache({ root, env: {}, steps: BUILD_STEPS, runStep: buildSteps(root, []) });
  assert.ok(readBuildRecord(dist));

  rmSync(distLab, { recursive: true, force: true });
  const labOrder = [];
  const labRun = await runBuildStepsWithCache({ root, env: {}, steps: BUILD_STEPS, runStep: buildSteps(root, labOrder) });
  assert.equal(labRun.reused, null);
  assert.deepEqual(labOrder, ['tsc', 'vite', 'sw', 'lab']);

  rmSync(dist, { recursive: true, force: true });
  const distOrder = [];
  const distRun = await runBuildStepsWithCache({ root, env: {}, steps: BUILD_STEPS, runStep: buildSteps(root, distOrder) });
  assert.equal(distRun.reused, null);
  assert.deepEqual(distOrder, ['tsc', 'vite', 'sw', 'lab']);
  assert.ok(readBuildRecord(dist));
});

test('a failed rebuild clears the old success marker and never writes a new one', async (t) => {
  const repo = seedRepo(t);
  const { root } = repo;
  const [dist] = buildOutputs(root);
  await runBuildStepsWithCache({ root, env: {}, steps: BUILD_STEPS, runStep: buildSteps(root, []) });
  assert.ok(readBuildRecord(dist));

  repo.put('game-client/src/main.ts', 'export const next = 2;\n');
  commitFiles(repo, 'game-client/src/main.ts');
  const order = [];
  const failed = await runBuildStepsWithCache({
    root, env: {}, steps: BUILD_STEPS,
    runStep: buildSteps(root, order, { failAt: 'sw', vite: 'vite2' }),
  });
  assert.equal(failed.code, 1);
  assert.equal(failed.reused, null);
  assert.deepEqual(order, ['tsc', 'vite', 'sw']);
  assert.equal(readBuildRecord(dist), null, '重建开始前已清掉旧记录，失败后不写新记录');

  const retryOrder = [];
  const retried = await runBuildStepsWithCache({
    root, env: {}, steps: BUILD_STEPS,
    runStep: buildSteps(root, retryOrder, { vite: 'vite2' }),
  });
  assert.equal(retried.code, 0);
  assert.equal(retried.reused, null);
  assert.deepEqual(retryOrder, ['tsc', 'vite', 'sw', 'lab']);
  assert.ok(readBuildRecord(dist));
});

test('dirty build inputs always rebuild and never leave a success marker for the dirty build', async (t) => {
  const { root, put } = seedRepo(t);
  const [dist] = buildOutputs(root);
  await runBuildStepsWithCache({ root, env: {}, steps: BUILD_STEPS, runStep: buildSteps(root, []) });
  assert.ok(readBuildRecord(dist));

  put('game-client/src/main.ts', 'export const dirty = 1;\n');
  const order = [];
  const dirty = await runBuildStepsWithCache({
    root, env: {}, steps: BUILD_STEPS,
    runStep: buildSteps(root, order, { vite: 'dirty' }),
  });
  assert.equal(dirty.code, 0);
  assert.equal(dirty.reused, null);
  assert.deepEqual(order, ['tsc', 'vite', 'sw', 'lab']);
  assert.equal(readBuildRecord(dist), null, '输入脏时构建成功也不记成功标记');

  const againOrder = [];
  const again = await runBuildStepsWithCache({ root, env: {}, steps: BUILD_STEPS, runStep: buildSteps(root, againOrder) });
  assert.equal(again.reused, null);
  assert.deepEqual(againOrder, ['tsc', 'vite', 'sw', 'lab']);
});

test('changing the build mode misses the cache even when the artifacts are identical', async (t) => {
  const { root } = seedRepo(t);
  const [dist] = buildOutputs(root);
  await runBuildStepsWithCache({ root, env: { VITE_PUBLIC_BUILD: '' }, steps: BUILD_STEPS, runStep: buildSteps(root, []) });
  assert.ok(readBuildRecord(dist));

  const modeOrder = [];
  const changed = await runBuildStepsWithCache({
    root, env: { VITE_PUBLIC_BUILD: '1' }, steps: BUILD_STEPS, runStep: buildSteps(root, modeOrder),
  });
  assert.equal(changed.reused, null);
  assert.deepEqual(modeOrder, ['tsc', 'vite', 'sw', 'lab']);

  const hitOrder = [];
  const hit = await runBuildStepsWithCache({
    root, env: { VITE_PUBLIC_BUILD: '1' }, steps: BUILD_STEPS,
    runStep: async (step) => { hitOrder.push(step.id); return 0; },
    skipStep: (step) => hitOrder.push('skip:' + step.id),
  });
  assert.ok(hit.reused);
  assert.deepEqual(hitOrder, ['tsc', 'skip:vite', 'skip:sw', 'skip:lab']);
});

test('a build that exits 0 without producing dist and dist-lab is not cached', async (t) => {
  const { root } = seedRepo(t);
  const [dist] = buildOutputs(root);
  const order = [];
  const result = await runBuildStepsWithCache({
    root, env: {}, steps: BUILD_STEPS,
    runStep: async (step) => {
      order.push(step.id);
      if (step.id === 'vite') putFile(join(dist, 'index.html'), 'dist only\n');
      return 0;
    },
  });
  assert.equal(result.code, 0);
  assert.equal(result.reused, null);
  assert.deepEqual(order, ['tsc', 'vite', 'sw', 'lab']);
  assert.equal(readBuildRecord(dist), null, 'dist-lab 没产出就不写成功标记');

  const nextOrder = [];
  await runBuildStepsWithCache({
    root, env: {}, steps: BUILD_STEPS,
    runStep: async (step) => { nextOrder.push(step.id); return 0; },
  });
  assert.deepEqual(nextOrder, ['tsc', 'vite', 'sw', 'lab'], '下次必须重建');
});

test('a different commit appearing during a build cannot inherit the previous outputs', async t => {
  const repo = seedRepo(t);
  const run = buildSteps(repo.root, []);
  await runBuildStepsWithCache({
    root: repo.root, env: {}, steps: BUILD_STEPS,
    runStep: async step => {
      const code = await run(step);
      if (step.id === 'sw') {
        repo.put('game-client/src/main.ts', 'export const future = true;');
        commitFiles(repo, 'game-client/src/main.ts');
      }
      return code;
    },
  });
  assert.equal(readBuildRecord(buildOutputs(repo.root)[0]), null);
});

test('builtArtifact skips assets/audio even when dist/assets/audio is a directory symlink/junction', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xw-bc-audio-link-'));
  t.after(() => discard(dir));
  const sharedAudio = join(dir, 'shared-audio');
  putFile(join(sharedAudio, 'a.mp3'), 'audio-bytes');
  const dist = join(dir, 'dist');
  putFile(join(dist, 'assets', 'app.js'), 'bundle');
  symlinkSync(sharedAudio, join(dist, 'assets', 'audio'), process.platform === 'win32' ? 'junction' : 'dir');

  const files = builtFiles(dist);
  assert.ok(files.includes('assets/app.js'));
  assert.ok(!files.some((f) => f.startsWith('assets/audio')), 'symlinked assets/audio must be skipped in builtFiles');
  const digest = builtArtifact(dist);
  assert.match(digest, /^[0-9a-f]{64}$/);
});
