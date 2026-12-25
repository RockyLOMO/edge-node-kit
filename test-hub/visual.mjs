/**
 * TestHub 动态视觉分片（服务端规划旁路，不进入 groupPlan）。
 *
 * splitVisualItems({ root, items }) 接收 checkout.plan 的 xiaowang 原始工作项，按每个目标 SHA 从受信任 Git 镜像的
 * 提交对象里读取并核对 game-client/tests/dynamic-visual/manifest.json（绝不以当前工作区检出为准），复用项目的
 * readCaseIndex / planDynamicRunners / shardCoverage / buildDynamicVisualPlan / runnerDependencies 合同：
 * - 只拆真正有多个分片的动态视觉 e2e 文件；wholeFile、无清单、无该 runner 或单分片文件原样返回；
 * - 每个文件默认覆盖清单里绑定到它的全部 caseHash，缺项、重复、过期或结构不一致直接拒绝；
 *   调用方显式传入 shardIndices（分片 index 子集）或 caseHashes（caseHash 子集）时可只生成选中的分片/用例，
 *   请求的 index/hash 不存在或文件本身不可分片时抛错，绝不静默少跑；
 * - 每片返回独立的视觉计划，只包含该文件的 runner、该片非空、其余分片为空，可直接配合 E2E_DYNAMIC_VISUAL_SHARD=<index> 执行；
 * - 所有同步 Git 读取都在 Worker 线程里批量化执行，避免阻塞 TestHub 服务端心跳。
 *
 * 客户端接线契约（与 agent.mjs 的 visualEnvironment 一致）：
 * - 服务端在 groupPlan 之前把带 visual 的条目旁路拼接，不把它们送进 groupPlan/domainCommand 分组；
 * - 客户端在独立运行目录写入 {...visual.plan, runId:<本机新 UUID>, artifactsRoot:<独立动态证据根>}，
 *   并设置 E2E_DYNAMIC_VISUAL_PLAN=<计划文件>、E2E_DYNAMIC_VISUAL_ROOT=<同一证据根>、
 *   E2E_DYNAMIC_VISUAL_SHARD=<visual.index>，以及独立的 E2E_ARTIFACTS_DIR / E2E_RUN_OWNER / E2E_RUN_ID。
 * 服务端只产出空 runId / artifactsRoot 占位，由客户端赋本机独立值。
 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { batchGitBlobs, git } from '../tools/testing/git.mjs';
import {
  DEFAULT_SHARD_COUNT,
  MANIFEST_PATH,
  buildDynamicVisualPlan,
  planDynamicRunners,
  readCaseIndex,
  runnerDependencies,
  sha256,
  shardCoverage,
} from '../game-client/tests/dynamic-visual/selection.mjs';
import { balanceShards } from './shard-balance.mjs';

const MAX_SHARD_BYTES = 64 * 1024;
const MAX_SHARD_COUNT = 65_536;
const WORKER_KIND = 'xw-testhub-visual';
const WORKER_TIMEOUT_MS = 120_000;
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const TREE_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const CASE_HASH_RE = /^[0-9a-f]{64}$/;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasControl = (text) => /[\x00-\x1f\x7f]/.test(text);

function safeRepoPath(value) {
  if (typeof value !== 'string' || !value || value.length > 1024 || hasControl(value)) return false;
  if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/.test(value)) return false;
  if (value.includes('\\') || value.includes(':')) return false;
  return value.split('/').every((part) => part && part !== '.' && part !== '..');
}

function describeError(error) {
  const raw = `${error?.stderr ?? ''} ${error?.message ?? ''}`
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return raw.slice(0, 240);
}

function missingGitPath(error) {
  const raw = `${error?.stderr ?? ''} ${error?.message ?? ''}`;
  return /does not exist|exists on disk|not a valid object name|invalid object name|bad revision|unknown revision/i.test(raw);
}

/* ────────────────────────── Worker side ────────────────────────── */

function sanitizeWorkerGitEnv() {
  for (const key of Object.keys(process.env)) {
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|NAMESPACE|PREFIX|SUPER_PREFIX|CEILING_DIRECTORIES)$/i.test(key)
      || /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/i.test(key)) {
      delete process.env[key];
    }
  }
  process.env.GIT_TERMINAL_PROMPT = '0';
  process.env.GIT_OPTIONAL_LOCKS = '0';
  process.env.GIT_NO_REPLACE_OBJECTS = '1';
  process.env.GIT_PAGER = 'cat';
  process.env.PAGER = 'cat';
}

function readBlobText(root, sha, rel) {
  try {
    return git(root, ['cat-file', 'blob', `${sha}:${rel}`]);
  } catch (error) {
    if (missingGitPath(error)) return null;
    throw new Error(`cannot read ${rel} at ${sha}: ${describeError(error)}`);
  }
}

/** 一次 Git 进程批量读提交里的文本；批处理失败或对象缺失时回退到现有单文件读取。 */
function loadTexts(root, sha, paths, known = new Map()) {
  const seen = new Set(known.keys());
  const pending = [];
  for (const rel of paths) {
    if (!safeRepoPath(rel) || seen.has(rel)) continue;
    seen.add(rel);
    pending.push(rel);
  }
  if (!pending.length) return known;
  const blobs = batchGitBlobs(root, sha, pending);
  for (const rel of pending) {
    const blob = blobs.get(rel);
    if (blob !== undefined) {
      known.set(rel, blob.toString('utf8'));
      continue;
    }
    const text = readBlobText(root, sha, rel);
    if (text !== null) known.set(rel, text);
  }
  return known;
}

function verifyCommit(root, sha) {
  if (typeof sha !== 'string' || !SHA_RE.test(sha)) throw new Error(`invalid commit sha: ${String(sha).slice(0, 80)}`);
  let commit;
  try {
    commit = git(root, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]).trim();
  } catch {
    throw new Error(`commit ${sha} is not available in the trusted mirror`);
  }
  if (commit !== sha) throw new Error(`commit ${sha} is not available in the trusted mirror`);
  let tree;
  try {
    tree = git(root, ['rev-parse', '--verify', '--quiet', `${sha}^{tree}`]).trim();
  } catch {
    throw new Error(`cannot resolve tree for commit ${sha}`);
  }
  if (!TREE_RE.test(tree)) throw new Error(`invalid tree for commit ${sha}`);
  return tree;
}

/** 从已验证提交读取并完整核对清单及全部 sources；没有清单返回 null，清单存在但过期/损坏直接抛错。 */
function readIndexAtCommit(root, sha) {
  const tree = verifyCommit(root, sha);
  const manifestText = readBlobText(root, sha, MANIFEST_PATH);
  if (manifestText === null) return null;
  let sourcePaths = [];
  try {
    const parsed = JSON.parse(manifestText);
    if (Array.isArray(parsed?.sources)) sourcePaths = parsed.sources.filter((entry) => typeof entry === 'string');
  } catch {
    // readCaseIndex 会给出无效 JSON 的 stale 诊断，这里只负责尽量预取可读的 sources。
  }
  const texts = loadTexts(root, sha, sourcePaths);
  const index = readCaseIndex(root, {
    read: (rel) => (rel === MANIFEST_PATH ? manifestText : (texts.has(rel) ? texts.get(rel) : null)),
  });
  if (!index || index.stale || !index.manifest || typeof index.digest !== 'string') {
    const detail = index?.problems?.length ? `: ${index.problems.join('; ')}` : '';
    throw new Error(`dynamic visual manifest at ${sha} is untrusted or stale${detail}`);
  }
  return { tree, index, texts };
}

/** 与 selection.visualInputFingerprint 同一条规则，但内容来自目标提交的 Git 对象而不是当前检出。 */
function fingerprintDependencies(deps, texts, sha, file) {
  const hash = createHash('sha256');
  for (const rel of [...deps].sort()) {
    const text = texts.get(rel);
    if (typeof text !== 'string') {
      throw new Error(`dynamic visual runner ${file} is missing dependency "${rel}" at ${sha}`);
    }
    hash.update(rel).update('\0').update(sha256(text.replace(/\r\n/g, '\n'))).update('\n');
  }
  return hash.digest('hex');
}

function splitForSha(root, sha, files, options = {}) {
  const loaded = readIndexAtCommit(root, sha);
  if (!loaded) return { sha, files: files.map((file) => ({ file, shards: null })) };
  const { tree, index, texts } = loaded;
  const manifest = index.manifest;
  for (const runner of manifest.runners) {
    if (!runner || runner.kind !== 'e2e' || runner.wholeFile === true) continue;
    const count = runner.shardCount ?? DEFAULT_SHARD_COUNT;
    if (!Number.isSafeInteger(count) || count < 1 || count > MAX_SHARD_COUNT) {
      throw new Error(`dynamic visual manifest at ${sha}: ${String(runner.file)} has an invalid shardCount`);
    }
  }
  const selected = { caseIds: manifest.cases.map((entry) => entry.caseId) };
  const planned = planDynamicRunners(selected, manifest);
  const outcomes = new Map();
  const pending = [];
  const depPaths = new Set();

  for (const file of files) {
    const runners = manifest.runners.filter((runner) => runner && runner.file === file);
    if (runners.length > 1) {
      throw new Error(`dynamic visual manifest at ${sha} lists ${file} more than once`);
    }
    const runner = runners[0];
    const boundCases = manifest.cases.filter((entry) => entry && (entry.spec === file || entry.unit === file));
    if (!runner) {
      if (boundCases.length) {
        throw new Error(`dynamic visual manifest at ${sha} binds cases to ${file} without a runner`);
      }
      outcomes.set(file, null);
      continue;
    }
    if (runner.kind !== 'e2e') {
      throw new Error(`dynamic visual manifest at ${sha} maps game-e2e file ${file} to a ${String(runner.kind)} runner`);
    }
    if (runner.wholeFile === true) {
      if (boundCases.length) {
        throw new Error(`dynamic visual manifest at ${sha} binds cases to whole-file spec ${file}`);
      }
      outcomes.set(file, null);
      continue;
    }
    const plannedRunner = planned.runners.find((entry) => entry.file === file && entry.kind === 'e2e');
    if (!plannedRunner || plannedRunner.wholeFile) {
      throw new Error(`dynamic visual manifest at ${sha} has no shardable e2e runner for ${file}`);
    }
    const hashes = Array.isArray(plannedRunner.cases) ? plannedRunner.cases : [];
    if (hashes.length !== boundCases.length) {
      throw new Error(`dynamic visual manifest at ${sha}: ${file} case coverage is inconsistent`);
    }
    for (let position = 0; position < hashes.length; position += 1) {
      const hash = hashes[position];
      if (typeof hash !== 'string' || !CASE_HASH_RE.test(hash) || hash !== boundCases[position].caseHash) {
        throw new Error(`dynamic visual manifest at ${sha}: ${file} has an invalid caseHash`);
      }
    }
    if (!hashes.length) {
      outcomes.set(file, null);
      continue;
    }
    if (new Set(hashes).size !== hashes.length) {
      throw new Error(`dynamic visual manifest at ${sha}: ${file} has duplicate caseHash values`);
    }
    if (!Number.isInteger(plannedRunner.shardCount) || plannedRunner.shardCount < 1
      || plannedRunner.shards.length !== plannedRunner.shardCount) {
      throw new Error(`dynamic visual manifest at ${sha}: ${file} has an invalid shardCount`);
    }
    const coverage = shardCoverage(hashes, plannedRunner.shards);
    if (coverage.length) {
      throw new Error(`dynamic visual manifest at ${sha}: ${file} shard coverage is inconsistent: ${coverage.join('; ')}`);
    }
    if (plannedRunner.shardCount <= 1) {
      outcomes.set(file, null);
      continue;
    }
    const deps = runnerDependencies(plannedRunner, manifest);
    for (const dep of deps) depPaths.add(dep);
    // 默认按耗时 LPT 均衡分片（有历史单用例耗时用中位数作权重，未跑过的 case 取 1 相对单位）；
    // balanceVisual === false 或显式关闭时保持 manifest 原始轮询分片。清单自身分片完整性已在上面校验。
    let runShards = plannedRunner.shards;
    if (options.balanceVisual !== false && plannedRunner.shardCount > 1) {
      const balanced = balanceShards(hashes, plannedRunner.shardCount, options.weights ?? {});
      if (shardCoverage(hashes, balanced).length) {
        throw new Error(`balanced shards for ${file} failed case coverage`);
      }
      runShards = balanced;
    }
    const indices = runShards
      .map((shard, shardIndex) => (shard.length ? shardIndex : -1))
      .filter((shardIndex) => shardIndex >= 0);
    if (!indices.length) {
      outcomes.set(file, null);
      continue;
    }
    pending.push({ file, plannedRunner: { ...plannedRunner, shards: runShards }, deps, indices });
  }

  if (pending.length) {
    loadTexts(root, sha, [...depPaths], texts);
    for (const item of pending) {
      const fingerprint = fingerprintDependencies(item.deps, texts, sha, item.file);
      const shards = [];
      for (const shardIndex of item.indices) {
        const cases = [...item.plannedRunner.shards[shardIndex]];
        const slots = Array.from({ length: item.plannedRunner.shardCount }, () => []);
        slots[shardIndex] = cases;
        const plan = buildDynamicVisualPlan({
          indexDigest: index.digest,
          runId: '',
          head: sha,
          workspaceFingerprint: tree,
          artifactsRoot: '',
          runners: [{
            file: item.file,
            kind: item.plannedRunner.kind,
            runner: item.plannedRunner.runner,
            scenarios: [...item.plannedRunner.scenarios],
            wholeFile: false,
            count: cases.length,
            cases: [...cases],
            shards: slots,
            shardCount: item.plannedRunner.shardCount,
            inputFingerprint: fingerprint,
          }],
        });
        shards.push({ index: shardIndex, count: item.plannedRunner.shardCount, plan });
      }
      outcomes.set(item.file, shards);
    }
  }

  return { sha, files: files.map((file) => ({ file, shards: outcomes.get(file) ?? null })) };
}

async function runWorkerTask(data) {
  sanitizeWorkerGitEnv();
  const results = [];
  for (const request of data.requests) results.push(splitForSha(data.root, request.sha, request.files, { weights: data.weights, balanceVisual: data.balanceVisual }));
  return { results };
}

if (!isMainThread && workerData?.kind === WORKER_KIND) {
  runWorkerTask(workerData).then(
    (result) => parentPort?.postMessage({ ok: true, result }),
    (error) => parentPort?.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) }),
  );
}

/* ────────────────────────── Main side ────────────────────────── */

function runVisualWorker(payload) {
  return new Promise((resolvePromise, rejectPromise) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { kind: WORKER_KIND, ...payload },
      execArgv: [],
    });
    let settled = false;
    let timer;
    const settle = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // 保留 error 监听直到退出，避免终止时的事件成为未处理错误；回调里的 settled 守卫会忽略后续事件。
      worker.on('error', () => {});
      worker.terminate().catch(() => {});
      if (error) rejectPromise(error);
      else resolvePromise(value);
    };
    timer = setTimeout(() => settle(new Error('visual split worker timed out')), WORKER_TIMEOUT_MS);
    timer.unref?.();
    worker.once('message', (message) => {
      if (message?.ok) settle(null, message.result);
      else settle(new Error(typeof message?.error === 'string' && message.error ? message.error : 'visual split worker failed'));
    });
    worker.once('error', (error) => settle(error instanceof Error ? error : new Error(String(error))));
    worker.once('exit', (code) => {
      if (!settled) settle(new Error(`visual split worker exited with code ${code}`));
    });
  });
}

/**
 * 把原始 checkout.plan 工作项里的动态视觉 e2e 文件按目标提交的公共清单契约拆成独立分片条目。
 * 非动态项、wholeFile 项、无清单项与不能产生多片的文件返回原对象；不可信或不一致直接抛错。
 */
export async function splitVisualItems({ root, items, shardIndices = null, caseHashes = null, weights = null, balanceVisual = true } = {}) {
  if (typeof root !== 'string' || !root || root.length > 4096 || hasControl(root)) {
    throw new TypeError('splitVisualItems requires a trusted root path');
  }
  if (!Array.isArray(items)) throw new TypeError('splitVisualItems requires an items array');

  const filesBySha = new Map();
  for (const [index, item] of items.entries()) {
    if (!isPlainObject(item)) throw new TypeError(`splitVisualItems item ${index} must be an object`);
    if (item.kind !== 'game-e2e') continue;
    if (typeof item.sha !== 'string' || !SHA_RE.test(item.sha)) {
      throw new Error(`splitVisualItems item ${index} has an invalid sha`);
    }
    if (typeof item.file !== 'string' || !item.file || item.file.length > 512 || hasControl(item.file)) {
      throw new Error(`splitVisualItems item ${index} has an invalid file`);
    }
    let files = filesBySha.get(item.sha);
    if (!files) {
      files = new Set();
      filesBySha.set(item.sha, files);
    }
    files.add(item.file);
  }
  if (!filesBySha.size) return [...items];

  const requests = [...filesBySha].map(([sha, files]) => ({ sha, files: [...files] }));
  // 显式指定分片或用例子集时，用户要的是 manifest 原始分片里的内容，绝不能先用 LPT 跨片重排再按下标切片。
  const effectiveBalanceVisual = balanceVisual === true && !shardIndices && !caseHashes;
  const response = await runVisualWorker({ root: resolve(root), requests, weights: effectiveBalanceVisual ? weights : null, balanceVisual: effectiveBalanceVisual });
  if (!isPlainObject(response) || !Array.isArray(response.results)) {
    throw new Error('visual split worker returned an invalid result');
  }
  const shardsByKey = new Map();
  for (const shaResult of response.results) {
    if (!isPlainObject(shaResult) || typeof shaResult.sha !== 'string' || !Array.isArray(shaResult.files)) {
      throw new Error('visual split worker returned an invalid result');
    }
    for (const fileResult of shaResult.files) {
      if (!isPlainObject(fileResult) || typeof fileResult.file !== 'string'
        || !(fileResult.shards === null || Array.isArray(fileResult.shards))) {
        throw new Error('visual split worker returned an invalid shard list');
      }
      shardsByKey.set(JSON.stringify([shaResult.sha, fileResult.file]), fileResult.shards);
    }
  }

  const output = [];
  const producedIndices = new Map();
  const matchedCaseHashes = new Map();
  for (const item of items) {
    if (item.kind !== 'game-e2e') {
      output.push(item);
      continue;
    }
    const key = JSON.stringify([item.sha, item.file]);
    if (!shardsByKey.has(key)) throw new Error(`visual split worker omitted ${item.file} at ${item.sha}`);
    const shards = shardsByKey.get(key);
    const wantShardIndices = shardIndices && Object.hasOwn(shardIndices, item.file) ? new Set(shardIndices[item.file]) : null;
    const wantCaseHashes = caseHashes && Object.hasOwn(caseHashes, item.file) ? new Set(caseHashes[item.file]) : null;
    if (!shards) {
      if (wantShardIndices || wantCaseHashes) throw new Error(`visual shard/case subset filter on non-sharded file: ${item.file}`);
      output.push(item);
      continue;
    }
    if (!shards.length) throw new Error(`visual split worker returned no shards for ${item.file} at ${item.sha}`);
    for (const shard of shards) {
      if (!isPlainObject(shard) || !Number.isSafeInteger(shard.index) || !Number.isSafeInteger(shard.count)
        || shard.index < 0 || shard.index >= shard.count || !isPlainObject(shard.plan)) {
        throw new Error(`visual split worker returned an invalid shard for ${item.file} at ${item.sha}`);
      }
      if (wantShardIndices && !wantShardIndices.has(shard.index)) continue;
      let plan = shard.plan;
      if (wantCaseHashes) {
        const runnerKey = Object.keys(shard.plan.runners)[0];
        const entry = shard.plan.runners[runnerKey];
        const kept = entry.cases.filter((hash) => wantCaseHashes.has(hash));
        if (!kept.length) continue;
        for (const hash of kept) {
          if (!matchedCaseHashes.has(item.file)) matchedCaseHashes.set(item.file, new Set());
          matchedCaseHashes.get(item.file).add(hash);
        }
        // 在分片自己的槽位放子集 cases，其余槽为空；cases 与 shards 的并集保持一致（shardCoverage 自洽）。
        plan = structuredClone(shard.plan);
        const nextRunner = plan.runners[runnerKey];
        nextRunner.cases = [...kept];
        nextRunner.shards = Array.from({ length: nextRunner.shardCount }, (_, slot) => (slot === shard.index ? [...kept] : []));
      }
      const entry = {
        ...item,
        files: [item.file],
        visual: { index: shard.index, count: shard.count, plan },
      };
      if (Buffer.byteLength(JSON.stringify(entry), 'utf8') >= MAX_SHARD_BYTES) {
        throw new Error(`visual shard ${item.file}#${shard.index} at ${item.sha} is not smaller than 64 KiB`);
      }
      output.push(entry);
      if (!producedIndices.has(item.file)) producedIndices.set(item.file, new Set());
      producedIndices.get(item.file).add(shard.index);
    }
    if (wantShardIndices) {
      const produced = producedIndices.get(item.file) ?? new Set();
      for (const index of wantShardIndices) {
        if (!produced.has(index)) throw new Error(`requested visual shard index ${index} for ${item.file} does not exist or is empty`);
      }
    }
    if (wantCaseHashes) {
      const matched = matchedCaseHashes.get(item.file) ?? new Set();
      for (const hash of wantCaseHashes) {
        if (!matched.has(hash)) throw new Error(`requested caseHash ${hash.slice(0, 16)}… is not in the selected shard subset of ${item.file}`);
      }
    }
  }
  return output;
}
