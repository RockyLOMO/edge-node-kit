import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { makeBundle, prepare } from '../checkout.mjs';

const TOKEN = 'testhub-delivery-token';
const TEST_FILE = 'test/sample.test.mjs';
const BASE_CONTENT = 'export const version = "base";\n';
const TARGET_CONTENT = 'export const version = "target";\n';

const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();
const fail = (res, status, message) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: message }));
};

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-qb', 'main']);
  git(dir, ['config', 'user.name', 'Test Fixture']);
  git(dir, ['config', 'user.email', 'fixture@example.invalid']);
  git(dir, ['config', 'core.autocrlf', 'false']);
}

function commitFile(repo, content, message) {
  const file = join(repo, TEST_FILE);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', message]);
  return git(repo, ['rev-parse', 'HEAD']);
}

function cloneWithoutRemote(repo, dest) {
  execFileSync('git', ['clone', '-q', '--no-hardlinks', repo, dest], { encoding: 'utf8', windowsHide: true });
  git(dest, ['remote', 'remove', 'origin']);
}

function deliveryFixture(t) {
  const root = tempDir(t, 'testhub-delivery-');
  const source = join(root, 'source');
  initRepo(source);
  const base = commitFile(source, BASE_CONTENT, 'base');
  const seedBase = join(root, 'seed-base');
  cloneWithoutRemote(source, seedBase);
  const target = commitFile(source, TARGET_CONTENT, 'target');
  const seedTarget = join(root, 'seed-target');
  cloneWithoutRemote(source, seedTarget);
  git(seedTarget, ['checkout', '-q', '--detach', base]);
  return { root, source, base, target, seedBase, seedTarget };
}

function configFor(clientDir, seedPath, url) {
  return {
    url,
    token: TOKEN,
    dir: clientDir,
    repos: { demo: { path: seedPath, profile: 'node' } },
  };
}

function offerFor(sha, extra = {}) {
  return {
    ledgerUnitId: 'unit-delivery',
    epoch: 0,
    attempt: 1,
    token: 'offer-token',
    repo: 'demo',
    branch: 'main',
    sha,
    file: TEST_FILE,
    kind: 'node',
    ...extra,
  };
}

async function startHub(t, handler) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    if (req.method !== 'GET' || req.headers.authorization !== `Bearer ${TOKEN}`) {
      fail(res, 401, 'unauthorized');
      return;
    }
    handler(req, res, new URL(req.url, 'http://127.0.0.1'));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

function sendBundle(res, bytes) {
  res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length });
  res.end(bytes);
}

test('auto delivery prefers local seed objects without contacting Hub', async (t) => {
  const { root, base, target, seedTarget } = deliveryFixture(t);
  assert.equal(git(seedTarget, ['rev-parse', 'HEAD']), base);
  assert.equal(git(seedTarget, ['rev-parse', '--verify', `${target}^{commit}`]), target);

  const hub = await startHub(t, (req, res) => fail(res, 500, 'unexpected Hub request'));
  const clientDir = join(root, 'client-auto');
  const checkout = await prepare({
    config: configFor(clientDir, seedTarget, hub.url),
    offer: offerFor(target),
  });

  assert.equal(checkout, join(clientDir, 'checkouts', 'demo', target));
  assert.equal(readFileSync(join(checkout, TEST_FILE), 'utf8'), TARGET_CONTENT);
  assert.deepEqual(hub.requests, []);
});

test('hub delivery requests incremental bundle by seed HEAD and falls back to full', async (t) => {
  const { root, source, base, target, seedBase, seedTarget } = deliveryFixture(t);
  assert.equal(git(seedTarget, ['rev-parse', 'HEAD']), base);
  assert.equal(git(seedTarget, ['rev-parse', '--verify', `${target}^{commit}`]), target);

  const serverConfig = { dir: join(root, 'server-cache'), repos: { demo: { path: source, profile: 'node' } } };
  const incremental = readFileSync(await makeBundle(serverConfig, 'demo', target, base));
  const full = readFileSync(await makeBundle(serverConfig, 'demo', target, null));
  let rejectIncremental = false;
  const hub = await startHub(t, (req, res, url) => {
    if (url.pathname !== `/v1/bundle/demo/${target}`) {
      fail(res, 404, 'not found');
      return;
    }
    const requestedBase = url.searchParams.get('base');
    if (requestedBase === base) {
      if (rejectIncremental) fail(res, 500, 'incremental unavailable');
      else sendBundle(res, incremental);
      return;
    }
    if (requestedBase === null) {
      sendBundle(res, full);
      return;
    }
    fail(res, 422, 'unexpected base');
  });

  const clientDir = join(root, 'client-hub');
  const config = configFor(clientDir, seedTarget, hub.url);
  const hubOffer = offerFor(target, { delivery: 'hub' });
  const checkout = await prepare({ config, offer: hubOffer });
  const incrementalRequest = `/v1/bundle/demo/${target}?base=${base}`;
  assert.equal(checkout, join(clientDir, 'checkouts', 'demo', target));
  assert.equal(readFileSync(join(checkout, TEST_FILE), 'utf8'), TARGET_CONTENT);
  assert.deepEqual(hub.requests, [incrementalRequest]);

  const reused = await prepare({
    config: configFor(clientDir, seedBase, hub.url),
    offer: offerFor(target, { delivery: 'seed' }),
  });
  assert.equal(reused, checkout);
  assert.deepEqual(hub.requests, [incrementalRequest]);

  rmSync(checkout, { recursive: true, force: true });
  const cached = await prepare({ config, offer: hubOffer });
  assert.equal(cached, checkout);
  assert.equal(readFileSync(join(cached, TEST_FILE), 'utf8'), TARGET_CONTENT);
  assert.deepEqual(hub.requests, [incrementalRequest]);

  rejectIncremental = true;
  hub.requests.length = 0;
  const fallbackDir = join(root, 'client-hub-fallback');
  const fallback = await prepare({
    config: configFor(fallbackDir, seedTarget, hub.url),
    offer: offerFor(target, { delivery: 'hub' }),
  });
  assert.equal(fallback, join(fallbackDir, 'checkouts', 'demo', target));
  assert.equal(readFileSync(join(fallback, TEST_FILE), 'utf8'), TARGET_CONTENT);
  assert.deepEqual(hub.requests, [
    incrementalRequest,
    `/v1/bundle/demo/${target}`,
  ]);
});

test('hub delivery falls back once to a full bundle when incremental content is invalid or lacks the target commit', async (t) => {
  const { root, source, base, target, seedTarget } = deliveryFixture(t);
  const serverConfig = { dir: join(root, 'server-cache'), repos: { demo: { path: source, profile: 'node' } } };
  const baseOnly = readFileSync(await makeBundle(serverConfig, 'demo', base, null));
  const full = readFileSync(await makeBundle(serverConfig, 'demo', target, null));
  let mode = 'invalid-header';
  const hub = await startHub(t, (req, res, url) => {
    if (url.pathname !== `/v1/bundle/demo/${target}`) {
      fail(res, 404, 'not found');
      return;
    }
    const requestedBase = url.searchParams.get('base');
    if (requestedBase === base) {
      sendBundle(res, mode === 'invalid-header' ? Buffer.from('HTTP-200-NOT-A-BUNDLE-MARKER\n') : baseOnly);
      return;
    }
    if (requestedBase === null) {
      sendBundle(res, full);
      return;
    }
    fail(res, 422, 'unexpected base');
  });
  const incrementalRequest = `/v1/bundle/demo/${target}?base=${base}`;
  const fullRequest = `/v1/bundle/demo/${target}`;

  for (const caseMode of ['invalid-header', 'missing-target']) {
    mode = caseMode;
    hub.requests.length = 0;
    const clientDir = join(root, `client-${caseMode}`);
    const checkout = await prepare({
      config: configFor(clientDir, seedTarget, hub.url),
      offer: offerFor(target, { delivery: 'hub' }),
    });
    assert.equal(checkout, join(clientDir, 'checkouts', 'demo', target));
    assert.equal(readFileSync(join(checkout, TEST_FILE), 'utf8'), TARGET_CONTENT);
    assert.deepEqual(hub.requests, [incrementalRequest, fullRequest], caseMode);
    assert.equal(existsSync(join(clientDir, 'bundles', 'demo', `${target}--${base}.bundle`)), false, caseMode);
  }
});

test('hub delivery reports redacted list-heads diagnostics when both incremental and full bundles are invalid', async (t) => {
  const { root, base, target, seedTarget } = deliveryFixture(t);
  const garbage = Buffer.from('HTTP-200-INVALID-BUNDLE-MARKER\n');
  const hub = await startHub(t, (req, res, url) => {
    if (url.pathname !== `/v1/bundle/demo/${target}`) {
      fail(res, 404, 'not found');
      return;
    }
    const requestedBase = url.searchParams.get('base');
    if (requestedBase === base || requestedBase === null) {
      sendBundle(res, garbage);
      return;
    }
    fail(res, 422, 'unexpected base');
  });
  const clientDir = join(root, 'client-two-invalid');
  await assert.rejects(
    prepare({
      config: configFor(clientDir, seedTarget, hub.url),
      offer: offerFor(target, { delivery: 'hub' }),
    }),
    (error) => {
      const message = String(error?.message ?? '');
      assert.match(message, /invalid git bundle/);
      assert.match(message, /stage=list-heads/);
      assert.match(message, /type=invalid-header/);
      assert.match(message, /bytes=\d+/);
      assert.match(message, /exit=\d+/);
      assert.ok(!message.includes('INVALID-BUNDLE-MARKER'));
      assert.ok(!message.includes(clientDir));
      assert.ok(!message.includes(hub.url));
      assert.ok(!message.includes(TOKEN));
      return true;
    },
  );
  assert.deepEqual(hub.requests, [`/v1/bundle/demo/${target}?base=${base}`, `/v1/bundle/demo/${target}`]);
  assert.equal(existsSync(join(clientDir, 'checkouts')), false);
  assert.deepEqual(readdirSync(join(clientDir, 'bundles', 'demo')), []);
});

test('hub delivery does not fall back when incremental download is cancelled or interrupted', async (t) => {
  const { root, source, base, target, seedTarget } = deliveryFixture(t);
  const serverConfig = { dir: join(root, 'server-cache'), repos: { demo: { path: source, profile: 'node' } } };
  const incremental = readFileSync(await makeBundle(serverConfig, 'demo', target, base));
  const full = readFileSync(await makeBundle(serverConfig, 'demo', target, null));
  const incrementalRequest = `/v1/bundle/demo/${target}?base=${base}`;

  for (const mode of ['cancel', 'network']) {
    const controller = new AbortController();
    const hub = await startHub(t, (req, res, url) => {
      if (url.pathname !== `/v1/bundle/demo/${target}`) {
        fail(res, 404, 'not found');
        return;
      }
      if (url.searchParams.get('base') === base) {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(incremental.length) });
        res.write(incremental.subarray(0, 8));
        if (mode === 'cancel') controller.abort();
        res.destroy();
        return;
      }
      if (url.searchParams.get('base') === null) {
        sendBundle(res, full);
        return;
      }
      fail(res, 422, 'unexpected base');
    });
    const clientDir = join(root, `client-${mode}`);
    await assert.rejects(
      prepare({
        config: configFor(clientDir, seedTarget, hub.url),
        offer: offerFor(target, { delivery: 'hub' }),
        signal: controller.signal,
      }),
      (error) => {
        if (mode === 'cancel') return error?.name === 'AbortError';
        const message = String(error?.message ?? '');
        assert.match(message, /network/i);
        assert.ok(!message.includes('invalid git bundle'));
        return true;
      },
    );
    assert.deepEqual(hub.requests, [incrementalRequest], mode);
    assert.equal(existsSync(join(clientDir, 'checkouts')), false, mode);
  }
});

test('seed delivery reports a missing local commit without network fallback', async (t) => {
  const { root, target, seedBase } = deliveryFixture(t);
  const hub = await startHub(t, (req, res) => fail(res, 500, 'unexpected Hub request'));
  const clientDir = join(root, 'client-seed');

  await assert.rejects(
    prepare({ config: configFor(clientDir, seedBase, hub.url), offer: offerFor(target, { delivery: 'seed' }) }),
    /seed repository does not contain requested commit/,
  );
  assert.deepEqual(hub.requests, []);
  assert.equal(existsSync(join(clientDir, 'checkouts')), false);
});

test('unknown delivery mode is rejected strictly before any checkout or network work', async (t) => {
  const root = tempDir(t, 'testhub-delivery-invalid-');
  const hub = await startHub(t, (req, res) => fail(res, 500, 'unexpected Hub request'));
  const clientDir = join(root, 'client-invalid');
  const config = {
    url: hub.url,
    token: TOKEN,
    dir: clientDir,
    repos: { demo: { path: join(root, 'seed-missing'), profile: 'node' } },
  };

  for (const delivery of ['git', 'HUB', null]) {
    await assert.rejects(
      prepare({ config, offer: offerFor('a'.repeat(40), { delivery }) }),
      /invalid offer\.delivery/,
    );
  }
  assert.deepEqual(hub.requests, []);
  assert.equal(existsSync(clientDir), false);
});

test('a valid advertised SHA with a truncated pack never publishes a checkout', async t => {
  const { root, source, base, target, seedBase } = deliveryFixture(t);
  const server = { dir: join(root, 'server-cache'), repos: { demo: { path: source, profile: 'node' } } };
  const packet = readFileSync(await makeBundle(server, 'demo', target, base));
  const pack = packet.indexOf(Buffer.from('\n\nPACK'));
  assert.ok(pack > 0);
  const hub = await startHub(t, (_req, res) => sendBundle(res, packet.subarray(0, pack + 10)));
  const dir = join(root, 'bad-pack');
  await assert.rejects(prepare({ config: configFor(dir, seedBase, hub.url), offer: offerFor(target, { delivery: 'hub' }) }), /git .*failed/);
  assert.equal(existsSync(join(dir, 'checkouts', 'demo', target)), false);
});
