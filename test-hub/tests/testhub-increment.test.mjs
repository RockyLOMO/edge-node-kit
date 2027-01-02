import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { selectIncrement } from '../increment.mjs';

const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();

function fixture(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'testhub-increment-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 250 }));
  const put = (name, data = 'fixture') => {
    const target = join(dir, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  };
  git(dir, ['init', '-qb', 'main']);
  git(dir, ['config', 'user.name', 'Test Fixture']);
  git(dir, ['config', 'user.email', 'fixture@example.invalid']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  for (const [name, data] of Object.entries(files)) put(name, data);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-qm', 'base']);
  const base = git(dir, ['rev-parse', 'HEAD']);
  const commit = (message = 'next') => {
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', message]);
    return git(dir, ['rev-parse', 'HEAD']);
  };
  return { dir, base, put, commit };
}

test('same SHA is an empty increment without repository access', async () => {
  const sha = 'a'.repeat(40);
  const result = await selectIncrement({
    path: join(tmpdir(), 'missing-testhub-increment-repo'), profile: 'node', base: sha, head: sha, tests: ['test/a.test.mjs'],
  });
  assert.deepEqual(result, { tests: [], changed: 0, review: null });
});

test('node skips documentation-only changes and selects exactly the changed chosen tests', async (t) => {
  const { dir, base, put, commit } = fixture(t, {
    'README.md': '# Base', 'docs/guide.md': '# Base', 'test/a.test.mjs': 'export {};',
    'test/b.test.mjs': 'export {};', 'src/app.js': 'export const value = 1;',
  });
  const tests = ['test/a.test.mjs', 'test/b.test.mjs'];

  put('docs/guide.md', '# Updated');
  const docsHead = commit('docs');
  assert.deepEqual(await selectIncrement({ path: dir, profile: 'node', base, head: docsHead, tests }),
    { tests: [], changed: 1, review: null });

  put('test/a.test.mjs', 'export const changed = true;');
  const testHead = commit('test');
  assert.deepEqual(await selectIncrement({ path: dir, profile: 'node', base: docsHead, head: testHead, tests }),
    { tests: ['test/a.test.mjs'], changed: 1, review: null });

  put('src/app.js', 'export const value = 2;');
  const sourceHead = commit('source');
  const unknown = await selectIncrement({ path: dir, profile: 'node', base: testHead, head: sourceHead, tests });
  assert.deepEqual(unknown.tests, []);
  assert.equal(unknown.changed, 1);
  assert.match(unknown.review, /src\/app\.js/);
});

test('maven and gradle map a changed Java test file back to its selected class', async (t) => {
  const { dir, base, put, commit } = fixture(t, {
    'module/src/test/java/com/acme/FooTest.java': 'class FooTest {}',
    'src/test/java/com/acme/BarTest.java': 'class BarTest {}',
  });
  put('module/src/test/java/com/acme/FooTest.java', 'class FooTest { int changed; }');
  const head = commit();
  const tests = ['com.acme.FooTest', 'com.acme.BarTest'];
  for (const profile of ['maven', 'gradle']) {
    assert.deepEqual(await selectIncrement({ path: dir, profile, base, head, tests }),
      { tests: ['com.acme.FooTest'], changed: 1, review: null });
  }
});

test('xiaowang maps focused docs and rejects an unmappable planned stage for review', async (t) => {
  const { dir, base, put, commit } = fixture(t, {
    'docs/guide.md': '# Base',
    'game-client/tests/unit/home/sample.test.ts': 'export {};',
  });

  put('docs/guide.md', '# Updated');
  const docsHead = commit('docs');
  assert.deepEqual(await selectIncrement({ path: dir, profile: 'xiaowang', base, head: docsHead, tests: [] }),
    { tests: ['@docs'], changed: 1, review: null });

  put('game-client/tests/unit/home/sample.test.ts', 'export const changed = true;');
  const testHead = commit('test');
  const planned = await selectIncrement({
    path: dir, profile: 'xiaowang', base: docsHead, head: testHead, tests: ['game-client/tests/unit/home/sample.test.ts'],
  });
  assert.deepEqual(planned.tests, []);
  assert.equal(planned.changed, 1);
  assert.match(planned.review, /game-typecheck/);
});
