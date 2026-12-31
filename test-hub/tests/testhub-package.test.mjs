import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const repoRoot = process.cwd().replace(/\\/g, '/').endsWith('/testhub') ? process.cwd() : join(process.cwd());

test('offline app.tgz unpacks into isolated dir with zero shared node_modules: Hub and TestAgent import and roundtrip over Socket.IO', (t) => {
  // 部分物理机的 TEMP 位于内存盘/subst 盘（如 T:\TEMP），Python 3.13 tarfile filter='data' 的 os.path.realpath 会报 WinError 1；
  // 用用户主目录（本地 NTFS 固定盘）作为临时基目录，保持 filter='data' 安全过滤不变。
  const base = mkdtempSync(join(homedir(), '.th-pkg-iso-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const tgz = join(base, 'app.tgz');
  const appDir = join(base, 'app');
  execFileSync('python', ['test-hub/package.py', tgz], { cwd: process.cwd(), encoding: 'utf8', timeout: 60_000 });
  assert.ok(existsSync(tgz));

  const extractPy = [
    'import tarfile,sys',
    't=tarfile.open(sys.argv[1],"r:gz")',
    'try: t.extractall(sys.argv[2], filter="data")',
    'except TypeError: t.extractall(sys.argv[2])',
    'names=t.getnames()',
    'print("\\n".join(names))',
  ].join('\n');
  const listOut = execFileSync('python', ['-c', extractPy, tgz, appDir], { encoding: 'utf8', timeout: 60_000 });
  assert.ok(listOut.includes('test-hub/vendor/socketio-server.mjs'));
  assert.ok(listOut.includes('test-hub/vendor/socketio-client.mjs'));
  assert.ok(listOut.includes('test-hub/agent-protocol.mjs'));
  assert.ok(listOut.includes('test-hub/trace-context.mjs'));
  assert.ok(listOut.includes('test-hub/build-info.json'));
  for (const rel of [
    'test-hub/git-auth.mjs', 'test-hub/branch-sync.mjs', 'test-hub/ga-workspace-sync.mjs', 'test-hub/toolchain.mjs', 'test-hub/retention.mjs',
    'test-hub/scripts/sync-public-mirror.mjs', 'shared/gm/client-error-core.mjs',
  ]) {
    assert.ok(listOut.split(/\r?\n/).includes(rel), '部署包必须包含 ' + rel);
  }
  const legacyBundleName = 'utils' + 'Bundle';
  assert.ok(!listOut.includes(legacyBundleName));

  // 负例：先验证删掉 vendor server 依赖时 socket.mjs 导入明确失败，再恢复验证正例
  const vServer = join(appDir, 'test-hub', 'vendor', 'socketio-server.mjs');
  const moved = vServer + '.moved';
  renameSync(vServer, moved);
  const probeUrl = pathToFileURL(join(appDir, 'test-hub', 'socket.mjs')).href;
  let negativeFailed = false;
  try {
    execFileSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(probeUrl)})`], {
      cwd: base,
      env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
      stdio: 'pipe',
      timeout: 30_000,
    });
  } catch {
    negativeFailed = true;
  } finally {
    renameSync(moved, vServer);
  }
  assert.equal(negativeFailed, true, 'missing required vendor module must cause explicit import failure');

  // 正例：在无源码树/无包内 node_modules 的隔离目录里启动 Hub 与 TestAgent 客户端模块并用 Socket.IO 跑通 health
  const script = `
    import assert from 'node:assert/strict';
    const serverMod = await import(${JSON.stringify(pathToFileURL(join(appDir, 'test-hub', 'server.mjs')).href)});
    await import(${JSON.stringify(pathToFileURL(join(appDir, 'test-hub', 'testagent', 'agent.mjs')).href)});
    const wsMod = await import(${JSON.stringify(pathToFileURL(join(appDir, 'test-hub', 'ga-workspace-sync.mjs')).href)});
    const bsMod = await import(${JSON.stringify(pathToFileURL(join(appDir, 'test-hub', 'branch-sync.mjs')).href)});
    assert.equal(typeof wsMod.createGaWorkspaceSync, 'function');
    assert.equal(typeof bsMod.createBranchSync, 'function');
    const { createSocket } = await import(${JSON.stringify(pathToFileURL(join(appDir, 'test-hub', 'socket.mjs')).href)});
    const { randomUUID, randomBytes } = await import('node:crypto');
    const { mkdirSync } = await import('node:fs');
    const dataDir = ${JSON.stringify(join(base, 'state'))};
    mkdirSync(dataDir, { recursive: true });
    const adminToken = 'adm-' + randomBytes(24).toString('hex');
    const agentToken = 'agt-' + randomBytes(24).toString('hex');
    const svc = await serverMod.start({ dir: dataDir, port: 0, adminToken, agents: { iso: agentToken }, repos: {} });
    try {
      const baseUrl = 'http://127.0.0.1:' + svc.server.address().port;
      const c = createSocket({ baseUrl, token: agentToken });
      const r = await c.call('health', { sessionId: randomUUID(), cpuPercent: 5, busy: false }, { timeoutMs: 4000 });
      assert.equal(r.ok, true);
      const nodes = await (await fetch(baseUrl + '/v1/nodes', { headers: { authorization: 'Bearer ' + adminToken } })).json();
      assert.equal(nodes.length, 1);
      assert.equal(nodes[0].machineKind, 'physical');
      assert.equal(nodes[0].transport, 'socket.io');
      const vs = await (await fetch(baseUrl + '/v1/viewer-status', { headers: { authorization: 'Bearer ' + adminToken } })).json();
      assert.ok(vs.github && vs.github.weight === 100 && !('githubRuns' in vs) && vs.anzhiServer && vs.anzhiServer.displayOnly === true && vs.cpuBudget && Array.isArray(vs.nodes));
      assert.ok(!JSON.stringify(vs).includes(agentToken) && !JSON.stringify(vs).includes(adminToken));
      c.close();
      console.log('ISOLATED_OK');
    } finally {
      await svc.close();
    }
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: base,
    env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 45_000,
  });
  assert.ok(out.includes('ISOLATED_OK'), out);
});
