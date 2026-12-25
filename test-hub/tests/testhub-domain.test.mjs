import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { selectorArgs } from '../../tools/testing/commands.mjs';
import { domainCommand, groupPlan } from '../domain.mjs';

const item = (kind, file, seconds, extra = {}) => ({
  branch: 'main', sha: 'a'.repeat(40), file, kind, seconds, ...extra,
});
const entryFor = (cwd) => join(resolve(cwd), 'tools', 'testing', 'command.mjs');
const FIXED = ['docs', 'browser-check', 'voice', 'server-typecheck', 'game-build'];

test('groupPlan splits per sha+branch+kind into balanced bounded batches and keeps fixed checks standalone', () => {
  const units = Array.from({ length: 13 }, (_, index) => item('game-unit', `game-client/tests/unit/home/u${index}.test.ts`, index + 1));
  const tooling = Array.from({ length: 7 }, (_, index) => item('tooling', `tools/testing/tests/t${index}.test.mjs`, 2));
  const server = Array.from({ length: 12 }, (_, index) => item('server-unit', `game-server/tests/save/s${index}.test.ts`, 3));
  const e2e = Array.from({ length: 4 }, (_, index) => item('game-e2e', `game-client/tests/e2e/home/e${index}.spec.ts`, 5));
  const otherBranch = item('game-unit', 'game-client/tests/unit/branch.test.ts', 7, { branch: 'preview' });
  const otherSha = item('game-unit', 'game-client/tests/unit/sha.test.ts', 11, { sha: 'b'.repeat(40) });
  const fixed = FIXED.map((kind) => item(kind, `@${kind}`, 1));
  const plan = groupPlan([...units, ...tooling, ...server, ...e2e, otherBranch, otherSha, ...fixed]);

  const unitsOut = plan.filter((entry) => entry.kind === 'game-unit' && entry.branch === 'main' && entry.sha === 'a'.repeat(40));
  assert.deepEqual(unitsOut.map((entry) => entry.files.length), [7, 6]);
  assert.equal(unitsOut[0].file, 'game-client/tests/unit/home/u0.test.ts');
  assert.equal(unitsOut[1].file, 'game-client/tests/unit/home/u7.test.ts');
  assert.equal(unitsOut[0].seconds, 28);
  assert.equal(unitsOut[1].seconds, 63);
  assert.deepEqual(unitsOut[0].files, units.slice(0, 7).map((entry) => entry.file));

  assert.deepEqual(plan.filter((entry) => entry.kind === 'server-unit').map((entry) => entry.files.length), [12]);
  assert.deepEqual(plan.filter((entry) => entry.kind === 'tooling').map((entry) => entry.files.length), [3, 2, 2]);
  assert.deepEqual(plan.filter((entry) => entry.kind === 'game-e2e'),
    e2e.map(entry => ({...entry, files: [entry.file]})));

  for (const kind of FIXED) {
    const matches = plan.filter((entry) => entry.kind === kind);
    assert.equal(matches.length, 1);
    assert.deepEqual(matches[0].files, [`@${kind}`]);
    assert.equal(matches[0].file, `@${kind}`);
  }
  assert.equal(plan.some((entry) => entry.branch === 'preview' && entry.kind === 'game-unit'), true);
  assert.equal(plan.some((entry) => entry.sha === 'b'.repeat(40) && entry.kind === 'game-unit'), true);
  assert.equal(plan.reduce((sum, entry) => sum + entry.files.length, 0), 13 + 7 + 12 + 4 + 2 + 5);
  assert.deepEqual(groupPlan([]), []);
});

test('domainCommand maps every kind to the managed entry with exact selectors and no arbitrary args', () => {
  const cwd = join(process.cwd(), 'fake-repo');
  const entry = entryFor(cwd);

  const tooling = domainCommand({
    cwd,
    offer: { kind: 'tooling', files: ['tools/testing/tests/a.test.mjs', 'tools/agent/tests/sub/b.test.mjs'], args: ['--grep', 'x'] },
  });
  assert.deepEqual(tooling, {
    exe: process.execPath,
    args: [entry, 'tooling', 'tools/testing/tests/a.test.mjs', 'tools/agent/tests/sub/b.test.mjs'],
  });

  const gameUnit = domainCommand({ cwd, offer: { kind: 'game-unit', files: ['game-client/tests/unit/home/a.test.ts'] } });
  assert.deepEqual(gameUnit.args, [entry, 'game-unit', 'tests/unit/home/a.test.ts']);

  const serverUnit = domainCommand({ cwd, offer: { kind: 'server-unit', files: ['game-server/tests/save/saves.test.ts'] } });
  assert.deepEqual(serverUnit.args, [entry, 'server-unit', 'tests/save/saves.test.ts']);

  const e2eFiles = ['game-client/tests/e2e/home/home.spec.ts', 'game-client/tests/e2e/auth/04-profiles-data.spec.ts'];
  const e2e = domainCommand({ cwd, offer: { kind: 'game-e2e', files: e2eFiles } });
  assert.deepEqual(e2e.args, [entry, 'game-e2e', ...selectorArgs({ kind: 'e2e', files: e2eFiles })]);
  assert.ok(e2e.args.slice(2).every((selector) => selector.startsWith('(?:^|') && selector.endsWith('$')));

  for (const kind of FIXED) {
    const command = domainCommand({ cwd, offer: { kind, files: [`@${kind}`] } });
    assert.deepEqual(command, { exe: process.execPath, args: [entry, kind] });
  }
});

test('domainCommand rejects unknown kinds, non-exact paths, cross-project files and oversized batches', () => {
  const cwd = join(process.cwd(), 'fake-repo');
  const rejected = [
    { kind: 'game-typecheck', files: ['@game-typecheck'] },
    { kind: 'tooling', files: [] },
    { kind: 'tooling', files: 'tools/testing/tests/a.test.mjs' },
    { kind: 'tooling', files: ['tools/agent/a.test.mjs'] },
    { kind: 'tooling', files: ['tools/testing/tests/../a.test.mjs'] },
    { kind: 'tooling', files: ['tools/testing/tests/a.test.mjs', 'tools/testing/tests/a.test.mjs'] },
    { kind: 'game-unit', files: ['game-client/tests/unit/home/a.test.ts', 'game-server/tests/save/saves.test.ts'] },
    { kind: 'game-unit', files: ['game-client/tests/unit/home/a.test.js'] },
    { kind: 'game-unit', files: ['/game-client/tests/unit/home/a.test.ts'] },
    { kind: 'game-unit', files: ['game-client\\tests\\unit\\home\\a.test.ts'] },
    { kind: 'game-unit', files: ['game-client/tests/unit/home/a.test.ts;--grep=x'] },
    { kind: 'server-unit', files: ['game-client/tests/unit/home/a.test.ts'] },
    { kind: 'game-e2e', files: ['game-client/tests/e2e/home/home.test.ts'] },
    { kind: 'game-e2e', files: ['tests/e2e/home/home.spec.ts'] },
    { kind: 'game-e2e', files: Array.from({ length: 4 }, (_, index) => `game-client/tests/e2e/home/e${index}.spec.ts`) },
    { kind: 'game-unit', files: Array.from({ length: 13 }, (_, index) => `game-client/tests/unit/home/u${index}.test.ts`) },
    ...FIXED.flatMap((kind) => [
      { kind, files: [`@${kind}`, `@${kind}`] },
      { kind, files: [`@${FIXED[(FIXED.indexOf(kind) + 1) % FIXED.length]}`] },
      { kind, files: [`@${kind} --help`] },
    ]),
  ];
  for (const offer of rejected) assert.throws(() => domainCommand({ cwd, offer }), JSON.stringify(offer));
  assert.throws(() => domainCommand({ cwd: '', offer: { kind: 'docs', files: ['@docs'] } }), /cwd/);
  assert.throws(() => domainCommand(), /cwd/);
});
