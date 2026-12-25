// 45 号 §2：运行目录的归属、路径、登记、清理和孤儿扫描（T05/T06）。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, existsSync, lstatSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_ORPHAN_AGE_MS,
  MAX_PROFILE_DIR_LENGTH,
  RUN_PREFIX,
  assertContained,
  claimRun,
  cleanupRun,
  ensureRunRoot,
  listResources,
  registerResource,
  releaseResource,
  removeBounded,
  resourceDir,
  runIdentity,
  scanOrphans,
} from '../../playwright/run-resources.mjs';
import { discard } from './support/discard.mjs';

const OWNER = '0f1e2d3c-4b5a-4968-8777-66554433aabb';
let counter = 0;
/**
 * 每个用例自己的 scratch 根：放在系统临时目录下，用例之间互不影响。
 * 目录名要短：系统临时目录在有的机器上本身就有 40 个字符（测试服1 的用户目录名长），
 * 再加运行目录 31 + `\profiles\` 10 + 资源名，profile 路径就超过 Chrome 的上限（116）——
 * 那是产品代码对真实路径的正确拒绝，不是用例想测的东西。用例自己的目录名取 8～9 个字符。
 */
const scratch = () => join(tmpdir(), `r${process.pid}-${++counter}`);
const identity = (root) => runIdentity({ E2E_RUN_ID: 'run-1', E2E_RUN_OWNER: OWNER, E2E_SCRATCH_ROOT: root });
/** 一个确认已经退出的进程：真实起一个子进程并等它结束，拿它的 PID 当样本（不伪造 PID 判定） */
function deadProcess() {
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(child.status, 0);
  return { pid: child.pid, host: hostname(), processStartedAt: 0 };
}

test('run identity is validated and derives the directory from run id and owner', () => {
  assert.throws(() => runIdentity({}), /missing or invalid/);
  assert.throws(() => runIdentity({ E2E_RUN_ID: 'run', E2E_RUN_OWNER: 'not-a-uuid' }), /missing or invalid/);
  assert.throws(() => runIdentity({ E2E_RUN_ID: '../escape', E2E_RUN_OWNER: OWNER }), /missing or invalid/);
  const root = scratch();
  assert.equal(runIdentity({ E2E_RUN_ID: 'run-1', E2E_RUN_OWNER: OWNER, E2E_SCRATCH_ROOT: 'relative/dir' }).scratch, resolve('relative/dir'), '显式配置的根按绝对路径解析');
  const first = identity(root);
  assert.equal(first.root, join(root, RUN_PREFIX + first.key));
  assert.match(first.key, /^[0-9a-f]{16}$/, '运行目录的哈希取 16 位：给持久化 profile 留出路径长度');
  assert.equal(first.key, identity(root).key, '同一个 runId + owner 派生同一个目录');
  const other = runIdentity({ E2E_RUN_ID: 'run-1', E2E_RUN_OWNER: 'ffffffff-ffff-4fff-8fff-ffffffffffff', E2E_SCRATCH_ROOT: root });
  assert.notEqual(first.key, other.key, '同 runId 不同 owner 是另一个目录');
  assert.equal(existsSync(root), false, '只算路径时不建目录');
});

test('the run root is created recursively, owned, re-enterable by the same identity and refused for another owner', () => {
  const root = scratch();
  const id = identity(root);
  ensureRunRoot(id);
  ensureRunRoot(id);
  assert.equal(readFileSync(join(id.root, 'owner'), 'utf8'), OWNER);
  // 建目录的进程就是持有者：目录一出现就带着持有者记录（不用等运行入口来认领），孤儿扫描之后认得它
  const holder = JSON.parse(readFileSync(join(id.root, 'holder.json'), 'utf8'));
  assert.equal(holder.pid, process.pid);
  assert.equal(holder.host, hostname());
  assert.ok(Date.now() - holder.createdAt < 5_000);
  assert.deepEqual(readdirSync(root), [RUN_PREFIX + id.key]);
  const intruder = { ...identity(root), owner: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' };
  assert.throws(() => ensureRunRoot(intruder), /different owner/);
  // 目录在、归属文件没了：不接管
  mkdirSync(join(root, RUN_PREFIX + 'orphan'), { recursive: true });
  assert.throws(() => ensureRunRoot({ ...identity(root), root: join(root, RUN_PREFIX + 'orphan') }), /ENOENT/);
});

test('paths must stay inside the scratch root and resource names cannot build a path out of it', () => {
  const root = scratch();
  const id = identity(root);
  const dir = resourceDir(id, 'profiles', 'ipad-abc123-1-9f');
  assert.ok(dir.startsWith(id.root + sep));
  assert.equal(readdirSync(dir).length, 0);
  assert.throws(() => resourceDir(id, 'profiles', '../../' + RUN_PREFIX + id.key), /Invalid E2E resource name/);
  assert.throws(() => resourceDir(id, 'profiles', 'a/b'), /Invalid E2E resource name/);
  assert.doesNotThrow(() => assertContained(root, dir));
  assert.throws(() => assertContained(root, tmpdir()), /escapes the scratch root/);
});

test('a persistent profile path that is too long for Chrome on Windows is refused before the browser starts', (t) => {
  // Chrome 的 Cache Storage 在 profile 目录下面还要再占 139 个字符，Windows 的路径到 260 个字符为止：
  // 超了以后 Service Worker 一直卡在 installing、声音缓存写不进去（2026-12-10 在测试服1 上就是这样）。
  const deep = join(tmpdir(), 'x'.repeat(80));
  t.after(() => discard(deep));
  const id = identity(deep);
  const name = 'p-0123456789ab-0-9f8e7d';
  const wouldBe = join(id.root, 'profiles', name);
  const short = identity(join(tmpdir(), `s${process.pid}`));
  t.after(() => discard(short.scratch));
  // 正常长度的临时目录根：放得下（系统临时目录 + 运行目录 31 + \profiles\ 10 + 名字 23）
  if (process.platform === 'win32') {
    assert.ok(join(short.root, 'profiles', name).length <= MAX_PROFILE_DIR_LENGTH, `本机的临时目录根（${short.scratch.length} 个字符）应当放得下`);
    assert.equal(resourceDir(short, 'profiles', name), join(short.root, 'profiles', name));
  }
  if (wouldBe.length <= MAX_PROFILE_DIR_LENGTH) return; // 这台机器上造不出超长的路径：这一条不适用
  // 别的资源（声音整包、服务数据）不受这个上限约束
  assert.doesNotThrow(() => resourceDir(id, 'voice-packs', 'maisie-1234'));
  if (process.platform !== 'win32') return;
  assert.throws(() => resourceDir(id, 'profiles', name), /too long for Chrome on Windows.*E2E_SCRATCH_ROOT/s);
  assert.equal(existsSync(join(id.root, 'profiles')), false, '超长的 profile 目录没有建出来');
});

test('resources are registered one file each, listed and released', () => {
  const root = scratch();
  const id = claimRun(identity(root));
  const file = registerResource(id, 'server', 4179, { childPid: 4242 });
  assert.ok(file.endsWith('server-4179.json'));
  registerResource(id, 'profile', 'ipad-a-1-x');
  assert.throws(() => registerResource(id, 'server', 4179), /EEXIST/, '同一个资源不能登记两次');
  const listed = listResources(id.root);
  assert.deepEqual(listed.map((r) => r.id).sort(), ['4179', 'ipad-a-1-x']);
  assert.equal(listed.find((r) => r.kind === 'server').childPid, 4242);
  assert.equal(listed.find((r) => r.kind === 'server').pid, process.pid, '登记的是当前进程');
  releaseResource(id, 'server', 4179);
  releaseResource(id, 'server', 4179);
  assert.deepEqual(listResources(id.root).map((r) => r.id), ['ipad-a-1-x']);
  const holder = JSON.parse(readFileSync(join(id.root, 'holder.json'), 'utf8'));
  assert.equal(holder.pid, process.pid);
});

test('cleanup removes an owned run directory and reports what it must not touch', async () => {
  const root = scratch();
  const id = identity(root);
  resourceDir(id, 'profiles', 'ipad-a-1-x');
  mkdirSync(join(id.root, '4179'), { recursive: true });
  writeFileSync(join(id.root, '4179', 'db.sqlite'), 'x');

  const report = await cleanupRun(id, { close: async () => undefined });
  assert.deepEqual(report, { removed: true, deferred: [] });
  assert.deepEqual(readdirSync(root), []);

  assert.deepEqual(await cleanupRun(id), { removed: false, deferred: [] }, '目录已经不在：没什么可做');

  const blocked = identity(root);
  resourceDir(blocked, 'profiles', 'ipad-b-1-y');
  const stopped = await cleanupRun(blocked, { close: async () => { throw new Error('server still running'); } });
  assert.equal(stopped.removed, false);
  assert.equal(stopped.deferred[0].code, 'CLOSE_FAILED');
  assert.ok(readdirSync(blocked.root).includes('profiles'), '服务没停就不删它的目录');

  const foreign = join(root, RUN_PREFIX + 'f'.repeat(32));
  mkdirSync(foreign);
  const stranger = { ...identity(root), root: foreign };
  const kept = await cleanupRun(stranger);
  assert.equal(kept.deferred[0].code, 'NO_OWNER');
  assert.ok(readdirSync(root).includes(RUN_PREFIX + 'f'.repeat(32)));
  writeFileSync(join(foreign, 'owner'), 'someone-else');
  assert.equal((await cleanupRun(stranger)).deferred[0].code, 'OTHER_OWNER');
});

test('removeBounded gives up with the error code instead of waiting forever', async () => {
  const root = scratch();
  const locked = join(root, 'locked');
  mkdirSync(locked, { recursive: true });
  writeFileSync(join(locked, 'db.sqlite'), 'x');
  // Windows：文件被别的进程独占打开时删不掉（EBUSY / EPERM）。让一个子进程独占打开它，模拟没退干净的浏览器。
  // POSIX 上打开着的文件照样能删，那里只验证正常删除。
  let holder = null;
  if (process.platform === 'win32') {
    const marker = join(root, 'locked.marker');
    const script = "$f = [System.IO.File]::Open($env:XW_LOCK_FILE, 'Open', 'ReadWrite', 'None'); [System.IO.File]::WriteAllText($env:XW_LOCK_MARK, 'locked'); Start-Sleep -Seconds 60";
    const shell = existsSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')) ? 'powershell.exe' : 'pwsh';
    holder = spawn(shell, ['-NoLogo', '-NoProfile', '-Command', script], { stdio: 'ignore', env: { ...process.env, XW_LOCK_FILE: join(locked, 'db.sqlite'), XW_LOCK_MARK: marker } });
    const deadline = Date.now() + 20_000;
    while (!existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(existsSync(marker), '占住文件的子进程没有起来');
  }
  try {
    const failure = await removeBounded(locked);
    if (holder) {
      assert.ok(failure && ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(failure.code), `expected a stubborn error, got ${JSON.stringify(failure)}`);
      assert.ok(readdirSync(locked).includes('db.sqlite'), '删不掉的目录原样留着');
    } else {
      assert.equal(failure, null);
    }
  } finally {
    if (holder) {
      const exited = once(holder, 'exit');
      holder.kill();
      await exited;
    }
  }
  assert.equal(await removeBounded(locked), null);
  assert.equal(await removeBounded(join(root, 'missing')), null, '不存在的路径不算失败');
});

/** Windows 上让一个子进程独占打开这个文件（别的进程删不掉它），模拟没退干净的浏览器或服务；返回释放它的函数。POSIX 上打开着的文件照样能删，返回 null */
async function lockFile(path) {
  if (process.platform !== 'win32') return null;
  const marker = path + '.locked';
  const script = "$f = [System.IO.File]::Open($env:XW_LOCK_FILE, 'Open', 'ReadWrite', 'None'); [System.IO.File]::WriteAllText($env:XW_LOCK_MARK, 'locked'); Start-Sleep -Seconds 60";
  const shell = existsSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')) ? 'powershell.exe' : 'pwsh';
  const holder = spawn(shell, ['-NoLogo', '-NoProfile', '-Command', script], { stdio: 'ignore', env: { ...process.env, XW_LOCK_FILE: path, XW_LOCK_MARK: marker } });
  const deadline = Date.now() + 20_000;
  while (!existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(existsSync(marker), '占住文件的子进程没有起来');
  return async () => {
    const exited = once(holder, 'exit');
    holder.kill();
    await exited;
  };
}

test('cleanup deletes the contents first and the holder record last, so a half-removed run directory can still be reclaimed', async () => {
  const root = scratch();
  const id = claimRun(identity(root));
  mkdirSync(join(id.root, '4179'), { recursive: true });
  mkdirSync(join(id.root, 'voice-packs'), { recursive: true });
  writeFileSync(join(id.root, 'voice-packs', 'maisie.pack'), 'x');
  const locked = join(id.root, '4179', 'dreamtown.sqlite');
  writeFileSync(locked, 'x');
  const release = await lockFile(locked);
  if (release) {
    try {
      const report = await cleanupRun(id);
      // 删到一半：声音包没了，数据库还在；持有者记录和归属记录留着，没被「一把全删」带走
      assert.equal(report.removed, false);
      assert.equal(report.deferred.length, 1);
      assert.equal(report.deferred[0].path, id.root);
      assert.match(report.deferred[0].detail, /1 项没删掉：4179/);
      assert.deepEqual(readdirSync(id.root).sort(), ['4179', 'holder.json', 'owner']);
      assert.ok(existsSync(locked), '被占着的文件原样留着');
    } finally {
      await release();
    }
  }
  assert.deepEqual(await cleanupRun(id), { removed: true, deferred: [] }, '占着它的进程退了以后再收一次就干净了');
  assert.deepEqual(readdirSync(root), []);
});

test('orphan scan removes only old directories whose holder and registered processes are all confirmed dead', async () => {
  const root = scratch();
  const now = Date.now();
  const dead = deadProcess();
  const live = { pid: process.pid, host: hostname(), processStartedAt: 0 };
  const old = now - DEFAULT_ORPHAN_AGE_MS - 1000;
  const make = (name, { createdAt = old, holder = dead, resources = [], owner = OWNER } = {}) => {
    const dir = join(root, RUN_PREFIX + name);
    mkdirSync(join(dir, 'resources'), { recursive: true });
    writeFileSync(join(dir, 'owner'), owner);
    if (holder) writeFileSync(join(dir, 'holder.json'), JSON.stringify({ ...holder, createdAt }));
    for (const [index, record] of resources.entries()) {
      writeFileSync(join(dir, 'resources', `server-${index}.json`), JSON.stringify({ kind: 'game-server', id: String(index), createdAt, ...record }));
    }
    return dir;
  };
  const gone = make('a'.repeat(32));
  const goneWithChild = make('1'.repeat(32), { resources: [{ ...dead, childPid: dead.pid }] });
  const recent = make('b'.repeat(32), { createdAt: now - 60_000 });
  const holderAlive = make('c'.repeat(32), { holder: live });
  const childAlive = make('d'.repeat(32), { resources: [{ ...dead, childPid: live.pid }] });
  const otherHost = make('e'.repeat(32), { holder: { ...dead, host: 'another-machine' } });
  // 45 号之前留下的目录：有归属记录、没有持有者记录
  const legacy = make('f'.repeat(32), { holder: null });
  const legacyStrangeOwner = make('2'.repeat(32), { holder: null, owner: 'someone-else' });
  const legacyBrokenHolder = make('3'.repeat(32), { holder: null });
  writeFileSync(join(legacyBrokenHolder, 'holder.json'), '{"no":"pid"}');
  const legacyChildAlive = make('4'.repeat(32), { holder: null, resources: [{ ...dead, childPid: live.pid }] });
  const plain = join(root, 'not-a-run');
  mkdirSync(plain);

  // 第一次扫描：没有持有者记录的目录刚建不久，按它自己的修改时间算年龄，都还新
  const short = (path) => path.slice(path.lastIndexOf(RUN_PREFIX) + RUN_PREFIX.length, path.lastIndexOf(RUN_PREFIX) + RUN_PREFIX.length + 1);
  const kept = (report) => [...report.kept].sort((a, b) => short(a.path).localeCompare(short(b.path))).map((k) => [short(k.path), k.reason]);
  const report = await scanOrphans({ scratch: root, now });
  assert.deepEqual(report.removed.sort(), [gone, goneWithChild].sort());
  assert.deepEqual(kept(report), [
    ['2', 'recent'], ['3', 'no holder record'], ['4', 'recent'],
    ['b', 'recent'], ['c', 'process live-or-reused'], ['d', 'process live-or-reused'], ['e', 'process unknown'], ['f', 'recent'],
  ]);
  assert.deepEqual(report.deferred, []);
  assert.ok(readdirSync(root).includes('not-a-run'), '不是运行目录的东西不碰');

  // 过了一天再扫：持有者还活着、子进程还活着、归属说不清、持有者记录读不出进程号的仍然留着；其余的都回收
  const later = now + DEFAULT_ORPHAN_AGE_MS + 3_600_000;
  const next = await scanOrphans({ scratch: root, now: later });
  assert.deepEqual(next.removed.sort(), [recent, legacy].sort(), '归属令牌对得上的旧目录回收');
  assert.deepEqual(kept(next), [
    ['2', 'no holder record'], ['3', 'no holder record'], ['4', 'process live-or-reused'],
    ['c', 'process live-or-reused'], ['d', 'process live-or-reused'], ['e', 'process unknown'],
  ]);
  assert.deepEqual(next.deferred, []);
  assert.ok(readdirSync(root).includes('not-a-run'), '不是运行目录的东西还是不碰');
  assert.deepEqual(await scanOrphans({ scratch: join(root, 'missing') }), { removed: [], deferred: [], kept: [] });
});

test('a junction or symlink standing in for the run root is refused', () => {
  const root = scratch();
  const id = identity(root);
  ensureRunRoot(id);
  const real = id.root + '.real';
  rmSync(id.root, { recursive: true });
  mkdirSync(real, { recursive: true });
  try {
    symlinkSync(real, id.root, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (['EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) return; // 这台机器不让建链接：这一条不适用
    throw error;
  }
  if (!lstatSync(id.root).isSymbolicLink()) return; // 建出来的不是链接：这台机器上这条不适用
  assert.throws(() => ensureRunRoot(id), /real directory|escapes/);
});

test('a run directory whose owner record vanished while it was in use fails with the reason and the way out, not a bare ENOENT (2026-12-18: %TEMP% on a test machine is swept every 8 hours)', (t) => {
  const root = scratch();
  const identity = runIdentity({ E2E_RUN_ID: 'run-swept', E2E_RUN_OWNER: OWNER, E2E_SCRATCH_ROOT: root });
  claimRun(identity);
  assert.ok(existsSync(identity.root));
  rmSync(join(identity.root, 'owner'));
  // 外部程序删了归属文件以后，同一个运行再进来：目录还在、owner 没了——说清楚可能的原因和怎么办
  assert.throws(() => claimRun(identity), (error) => /exists but has no owner record/.test(error.message)
    && /E2E_SCRATCH_ROOT/.test(error.message) && error.cause?.code === 'ENOENT');
  // 整个目录被删光则是另一回事：下一次进来重新建、重新写 owner，照常能用
  rmSync(identity.root, { recursive: true, force: true });
  claimRun(identity);
  assert.equal(readFileSync(join(identity.root, 'owner'), 'utf8'), OWNER);
  t.after(() => discard(root));
});
