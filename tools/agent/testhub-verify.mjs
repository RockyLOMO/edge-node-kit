/**
 * 正式发布候选（target=main）的 TestHub 统一验证与证据核验。
 *
 * 单一入口：main 候选不再读取或执行本机 `npm run verify`，只认 TestHub 在精确候选合并提交 SHA 上跑出的结果。
 * - 分页只读拉取：GET /v1/jobs/<id>、GET /v1/jobs/<id>/results（游标翻页）、GET /v1/units/<id>/result（cases 翻页）。
 * - 多批次合并复用 TestHub `mergeRetrySummaries`（后一批按同一文件 / 同一视觉分片覆盖前一批未执行项），不另写合并规则。
 * - 选择器从当前候选干净工作区的 focused createPlan 独立计算（selectorsForStage 同源映射），覆盖逐文件与视觉全分片核验。
 * - 强制回归逐用例证明组装成标准 evidence.phases 后交现有 candidateProof / regressionGate（isCase / isPass / RED 记录原样生效）。
 * - 动态视觉采集拉回本地持久缓存目录（不放进候选 git 工作区），逐文件 SHA-256 核验后调用现有 dynamicVisualEvidenceProblems；
 *   需要人工/视觉代理签收时保持已拉回的 reviews.json 与签收后报告不被重拉覆盖，提示用 visual:review 签收后带同一 --testhub-batch 重跑。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  blocked, candidateProof, pushFastForward, stale, verificationPlan, withCandidateWorktree,
} from './integration.mjs';
import { repoContext } from './state.mjs';
import { FIXED_TOKENS } from '../../test-hub/domain.mjs';
import { selectorsForStage } from '../../test-hub/submit-plan.mjs';

export const TESTHUB_RELEASE_BRANCH_PREFIX = 'test/release-';

const TERMINAL_BATCH = new Set(['passed', 'failed', 'blocked', 'cancelled']);
const SHA40_RE = /^[0-9a-f]{40}$/i;
const JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CASE_DETAIL_BATCH = 1000;
const MAX_CASE_PAGES = 50;

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function testhubReleaseBranch(candidateSha) {
  if (!SHA40_RE.test(String(candidateSha ?? ''))) throw blocked('Invalid candidate SHA for TestHub release branch');
  return `${TESTHUB_RELEASE_BRANCH_PREFIX}${String(candidateSha).toLowerCase()}`;
}

/** 无 TestHub 固定 token、在候选工作区本地执行的轻量只读检查 / 构建阶段（skills:check 属轻量只读检查，server-build 属构建而非测试套件）。 */
const LOCAL_STAGE_IDS = new Set(['skills', 'server-build']);

/** 阶段选择器：固定 token 与精确文件复用 TestHub submit-plan selectorsForStage；game-typecheck 由 @game-build 第 1 步覆盖；本地阶段返回 []。 */
export function stageSelectors(stage) {
  if (!isObj(stage) || typeof stage.id !== 'string') throw blocked('Verification stage must have string id');
  if (stage.id === 'game-typecheck') return [FIXED_TOKENS['game-build']];
  if (LOCAL_STAGE_IDS.has(stage.id)) return [];
  try { return selectorsForStage(stage); } catch (error) { throw blocked(error.message); }
}

/** 默认本地轻量/构建阶段执行器：直接用候选 worktree 里的 commands.mjs 算 argv（非测试套件），退出码非 0 即失败。 */
async function defaultLocalStageRunner(path, stage) {
  const { execFileSync } = await import('node:child_process');
  const { existsSync: ex } = await import('node:fs');
  const cmdPath = ex(join(path, 'tools', 'testing', 'commands.mjs'))
    ? pathToFileURL(join(path, 'tools', 'testing', 'commands.mjs')).href
    : new URL('../../tools/testing/commands.mjs', import.meta.url).href;
  const { jobCommands } = await import(cmdPath);
  const cmds = jobCommands(path, stage.id);
  for (const c of cmds) {
    execFileSync(process.execPath, c.args, { cwd: c.cwd, stdio: 'pipe', timeout: 300_000 });
  }
}

/** 默认只读 HTTP 读取器：进程内调用 test-hub/cli.mjs 的 loadConfig / apiRequest / binaryRequest，绝不经 shell。 */
export async function createDefaultTestHubReader() {
  const cli = await import('../../test-hub/cli.mjs');
  const config = await loadConfigSafe(cli);
  return {
    async batchSummary(batchId) {
      return cli.apiRequest(config, { method: 'GET', route: `/v1/jobs/${encodeURIComponent(batchId)}` }, globalThis.fetch);
    },
    async batchUnitsPage(batchId, { after = null, limit = 200 } = {}) {
      const qs = new URLSearchParams({ limit: String(limit) });
      if (after) qs.set('after', after);
      return cli.apiRequest(config, { method: 'GET', route: `/v1/jobs/${encodeURIComponent(batchId)}/results?${qs}` }, globalThis.fetch);
    },
    async unitDetail(detailUrl, query = {}) {
      const sp = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) sp.set(k, String(v));
      const qs = sp.toString();
      const sepStr = String(detailUrl).includes('?') ? '&' : '?';
      return cli.apiRequest(config, { method: 'GET', route: String(detailUrl) + (qs ? sepStr + qs : ''), timeoutMs: 60_000 }, globalThis.fetch);
    },
    async listEvidence(unitId) {
      return cli.apiRequest(config, { method: 'GET', route: `/v1/units/${encodeURIComponent(unitId)}/evidence` }, globalThis.fetch);
    },
    async evidenceBytes(unitId, name) {
      const encoded = String(name).split('/').map(encodeURIComponent).join('/');
      return cli.binaryRequest(config, `/v1/units/${encodeURIComponent(unitId)}/evidence/${encoded}`, globalThis.fetch);
    },
  };
}

async function loadConfigSafe(cli) {
  const config = await cli.loadConfig();
  // 回环 NO_PROXY：与 test-hub/cli.mjs 主流程保持一致，避免代理截胡本机或内网地址
  if (process.env.NO_PROXY === undefined) process.env.NO_PROXY = '127.0.0.1,localhost';
  return config;
}

async function readBatchUnitPages(reader, batchId) {
  const units = [];
  let after = null;
  let meta = null;
  for (let page = 0; page < 200; page++) {
    const res = await reader.batchUnitsPage(batchId, { after, limit: 200 });
    if (!isObj(res) || !Array.isArray(res.units)) throw blocked(`TestHub batch ${batchId} results endpoint returned invalid payload (Hub needs /results endpoint)`);
    meta ??= { status: res.status ?? null, done: res.done === true };
    units.push(...res.units);
    if (!res.nextAfter) break;
    after = res.nextAfter;
  }
  return { meta, units };
}

async function readUnitCases(reader, u, cache) {
  if (cache.has(u.unitId)) return cache.get(u.unitId);
  const promise = (async () => {
    if (typeof u.detailUrl !== 'string' || !u.detailUrl.startsWith('/v1/units/')) return null;
    const first = await reader.unitDetail(u.detailUrl, { cases: 'all', limit: CASE_DETAIL_BATCH });
    if (!first?.detail?.available || first.detail.kind === 'ga-unit-summary') return null;
    const all = [...(first.detail.cases?.items ?? [])];
    let next = first.detail.cases?.nextAfter;
    for (let p = 0; next !== null && next !== undefined && p < MAX_CASE_PAGES; p++) {
      const page = await reader.unitDetail(u.detailUrl, { cases: 'all', limit: CASE_DETAIL_BATCH, after: next });
      if (!page?.detail?.cases) break;
      all.push(...(page.detail.cases.items ?? []));
      next = page.detail.cases.nextAfter;
    }
    return { unexpectedSkips: first.detail.unexpectedSkips ?? 0, casesTruncated: first.detail.casesTruncated === true, cases: all };
  })();
  cache.set(u.unitId, promise);
  return promise;
}

function fileSetOf(u) {
  const list = Array.isArray(u.files) && u.files.length ? u.files : (u.file ? [u.file] : []);
  return list.map(String);
}

function summarizeStageCoverage(plan, mergedUnits, candidateSha, stage) {
  const selectors = stageSelectors(stage);
  const problems = [];
  const matched = new Map();

  if (selectors.length) {
    for (const sel of selectors) {
      const involving = mergedUnits.filter((u) => fileSetOf(u).includes(sel));
      const onCandidate = involving.filter((u) => u.sha === candidateSha);
      const others = involving.filter((u) => u.sha !== candidateSha);
      if (!onCandidate.length) {
        if (others.length) problems.push({ code: 3, text: `selector ${sel} was covered by units on another SHA (${[...new Set(others.map((u) => String(u.sha).slice(0, 10)))].join(', ')}), not candidate ${candidateSha.slice(0, 10)}` });
        else problems.push({ code: 2, text: `selector ${sel} has no TestHub unit in the supplied batches` });
        continue;
      }
      const failedOrActive = onCandidate.filter((u) => u.state !== 'passed' || u.started === false);
      if (failedOrActive.length) {
        const first = failedOrActive[0];
        const isRealFailure = first.state === 'failed';
        problems.push({ code: isRealFailure ? 1 : 2, text: `selector ${sel} unit ${first.unitId} is ${first.state}${first.error ? ` (${String(first.error).slice(0, 180)})` : ''}` });
        continue;
      }
      const visual = onCandidate.filter((u) => u.visual && Number.isSafeInteger(u.visual.index));
      if (visual.length) {
        const counts = [...new Set(visual.map((u) => u.visual.count))];
        const count = counts[0];
        const idxSet = new Set(visual.map((u) => u.visual.index));
        const missingIdx = [];
        for (let i = 0; i < (Number.isSafeInteger(count) ? count : 0); i++) if (!idxSet.has(i)) missingIdx.push(i);
        if (counts.length !== 1 || !count || missingIdx.length) {
          problems.push({ code: 2, text: `selector ${sel} visual shards incomplete (count=${counts.join('/')}, missing indexes: ${missingIdx.slice(0, 10).join(', ')})` });
          continue;
        }
        for (const u of visual) matched.set(u.unitId, u);
      } else {
        for (const u of onCandidate) matched.set(u.unitId, u);
      }
    }
  } else {
    // 无显式文件列表的阶段（如测试夹具合成阶段）：按 kind 匹配且候选上全部通过
    const byKind = mergedUnits.filter((u) => u.kind === stage.id);
    const onCandidate = byKind.filter((u) => u.sha === candidateSha);
    if (!onCandidate.length) {
      problems.push({ code: 2, text: `stage ${stage.id} has no TestHub unit (kind=${stage.id}) for candidate SHA` });
    } else {
      const notPassed = onCandidate.filter((u) => u.state !== 'passed' || u.started === false);
      if (notPassed.length) {
        const f = notPassed[0];
        problems.push({ code: f.state === 'failed' ? 1 : 2, text: `stage ${stage.id} unit ${f.unitId} is ${f.state}` });
      } else {
        for (const u of onCandidate) matched.set(u.unitId, u);
      }
    }
  }
  return { selectors, matched: [...matched.values()], problems };
}

/** 校验候选合并提交在临时干净工作区中的 focused 计划与 TestHub 选择器（供 --testhub-prepare 使用）。 */
export async function planTestHubReleaseCandidate(repo, candidateSha, taskId, targetSha, worktreeRoot, dependencyRoot = null) {
  return withCandidateWorktree(repo, candidateSha, worktreeRoot, async (candidatePath) => {
    const plan = await verificationPlan(candidatePath, taskId, targetSha, 'focused', dependencyRoot);
    const selectors = new Set();
    const blockers = [...(plan.blocked ?? [])];
    if (plan.level === 'T4') blockers.push('Candidate verification plan is T4 full; run TestHub --suite full instead');
    for (const stage of plan.tests ?? []) {
      const list = stageSelectors(stage);
      for (const sel of list) selectors.add(sel);
    }
    const retainVisualEvidence = (plan.dynamicVisual?.runners ?? []).some((r) => r && (r.count > 0 || r.wholeFile));
    if (selectors.size > 512) blockers.push(`Focused plan has ${selectors.size} selectors (> TestHub 512 per batch); split candidate batches`);
    return {
      plan: { level: plan.level, coverage: plan.coverage, baseSha: plan.baseSha, headSha: plan.headSha, testStages: (plan.tests ?? []).length },
      branch: testhubReleaseBranch(candidateSha),
      selectors: [...selectors].sort(),
      retainVisualEvidence,
      blockers: [...new Set(blockers)],
    };
  });
}

async function pullVisualUnitEvidence(reader, unit, destDir, candidateSha) {
  mkdirSync(destDir, { recursive: true });
  const listed = await reader.listEvidence(unit.unitId);
  const hubNames = new Set((listed?.files ?? []).map((f) => String(f.name)));
  const indexName = 'visual-evidence.json';
  if (!hubNames.has(indexName)) {
    throw blocked(`Visual unit ${unit.unitId} has no visual-evidence.json on Hub (submit with retainVisualEvidence on updated Hub/TestAgent)`);
  }
  const metaBuf = await reader.evidenceBytes(unit.unitId, indexName);
  const meta = JSON.parse(Buffer.isBuffer(metaBuf) ? metaBuf.toString('utf8') : String(metaBuf));
  if (meta?.complete !== true || meta?.status !== 'finished') {
    throw blocked(`Visual unit ${unit.unitId} visual evidence recovery is incomplete (status=${meta?.status ?? 'unknown'}, missing=${meta?.missing?.length ?? '?'})`);
  }
  const signedLocally = existsSync(join(destDir, 'reviews.json'));

  for (const item of meta.files ?? []) {
    if (!item?.uploaded || typeof item.name !== 'string') continue;
    if (item.name.includes('\\') || item.name.startsWith('/') || item.name.split('/').some((s) => !s || s === '.' || s === '..')) {
      throw blocked(`Unsafe visual evidence relative path: ${item.name}`);
    }
    const localPath = resolve(destDir, ...item.name.split('/'));
    if (!localPath.startsWith(resolve(destDir) + sep)) throw blocked('Visual evidence path escapes destination');
    // 本地已有 reviews.json（已签收）时，manifest/summary/metrics 已被 visual:review 更新，绝不拿 Hub 未签收版覆盖。
    if (signedLocally && (item.name === 'manifest.json' || item.name === 'summary.json' || item.name === 'metrics.json')) continue;
    if (existsSync(localPath)) continue; // 已下载过的文件由 dynamicVisualEvidenceProblems / verifyCaseArtifacts 全量核 sha256
    const hubCandidates = ['visual/' + item.name, item.name];
    const hubPath = hubCandidates.find((n) => hubNames.has(n));
    if (!hubPath) throw blocked(`Visual evidence file declared in index is missing on Hub: ${item.name}`);
    const buf = await reader.evidenceBytes(unit.unitId, hubPath);
    if (!Buffer.isBuffer(buf)) throw blocked(`Non-binary evidence response for ${item.name}`);
    if ((item.size !== undefined && buf.length !== item.size) || (item.sha256 && sha256Hex(buf) !== String(item.sha256).toLowerCase())) {
      throw stale(`Downloaded visual evidence hash/size mismatch for unit ${unit.unitId} file ${item.name}`);
    }
    mkdirSync(dirname(localPath), { recursive: true });
    const tmp = localPath + `.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
    writeFileSync(tmp, buf);
    renameSync(tmp, localPath);
  }

  const manifestPath = join(destDir, 'manifest.json');
  if (!existsSync(manifestPath)) throw blocked(`Pulled visual unit ${unit.unitId} lacks manifest.json`);
  if (!existsSync(join(destDir, 'summary.json')) || !existsSync(join(destDir, 'metrics.json'))) {
    throw blocked(`Pulled visual unit ${unit.unitId} lacks summary.json or metrics.json (incomplete report for review-store)`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  // 采集端 manifest.head 来自 git rev-parse --short HEAD（短 SHA），候选是全 40 位 SHA：按短前缀归属校验，拒绝真不同提交。
  if (typeof manifest.head === 'string' && manifest.head && (manifest.head.length < 7 || !candidateSha.startsWith(manifest.head))) {
    throw stale(`Capture manifest.head ${manifest.head} differs from candidate ${candidateSha}`);
  }
  return { dir: destDir, cases: Array.isArray(manifest.cases) ? manifest.cases.length : 0 };
}

/** 由 candidateSha + 选择器集合派生的确定性 UUID（同候选同选择器重试幂等复用同一 TestHub 批次，不重复排队）。 */
function deterministicBatchUuid(text) {
  const h = sha256Hex(Buffer.from(text, 'utf8'));
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** 默认 TestHub 执行器：进程内调用 test-hub/cli.mjs 的 executeRunToTerminal（含 30 分钟确认门禁与 infra 补跑合并）。 */
export async function defaultTesthubRunner({ branch, selectors, candidateSha, retainVisualEvidence, confirmYes = false }) {
  const cli = await import('../../test-hub/cli.mjs');
  if (process.env.NO_PROXY === undefined) process.env.NO_PROXY = '127.0.0.1,localhost';
  const config = await cli.loadConfig();
  const id = deterministicBatchUuid(`${candidateSha}\n${[...selectors].sort().join(',')}\n${retainVisualEvidence ? 'visual' : 'no-visual'}`);
  const request = {
    kind: 'run', repo: 'xiaowang', branches: [branch], maxWaitSeconds: 3600, timeoutMs: 180_000,
    confirmYes: confirmYes === true,
    body: {
      repo: 'xiaowang', branches: [branch], tests: [...selectors], id,
      ...(retainVisualEvidence ? { retainVisualEvidence: true } : {}),
    },
  };
  const result = await cli.executeRunToTerminal(request, config, globalThis.fetch, (ms) => new Promise((r) => setTimeout(r, ms)));
  const payload = result?.payload ?? {};
  const chain = Array.isArray(payload.batchChain) && payload.batchChain.length ? payload.batchChain : (payload.id ? [payload.id] : [id]);
  return {
    batchIds: chain,
    code: result?.code ?? 1,
    message: payload.message || payload.reason || null,
    estimatedHubSeconds: payload.estimatedHubSeconds ?? null,
  };
}

/**
 * main 候选门禁主函数（在干净的候选 detached 工作区 path 内调用，path HEAD 必须等于 headSha）。
 * batchIds：调用方经 CLI --testhub-batch 或任务记录提供的 TestHub 批号；每次都对 Hub 实时重读核验，不信本地缓存结论。
 */
export async function verifyCandidateOnTestHub(path, {
  taskId, kind, baseSha, sourceBaseSha, headSha, sourceSha, phase, coverage = 'focused',
  batchIds = [], testhubReader = null, testhubRunner = null, dependencyRoot = null, localStageRunner = null,
} = {}) {
  let ids = [...new Set((Array.isArray(batchIds) ? batchIds : []).map(String).map((s) => s.trim()).filter(Boolean))];
  for (const id of ids) if (!JOB_ID_RE.test(id)) throw blocked(`Invalid TestHub batch id: ${id}`);
  let reused = ids.length > 0;

  const plan = await verificationPlan(path, taskId, baseSha, coverage, dependencyRoot);
  if (!Array.isArray(plan.tests) || !plan.tests.length || plan.blocked?.length) {
    throw blocked(`Candidate focused verification plan is blocked or empty: ${(plan.blocked ?? []).join('; ')}`);
  }
  // 前置校验全部阶段选择器映射：任何无 TestHub 映射的阶段在推分支/提交测试/拉批次之前 fail closed
  const plannedSelectors = planSelectors(plan);
  // 高风险代码改动 Bug 无有效回归清单时，用同一 readRegressionManifest 在提交 TestHub 前就拦住（避免白跑一批）
  if (kind === 'bug' && (plan.changedFiles ?? []).some((c) => /^(?:game-client|game-server|shared)\/src\//.test(typeof c === 'string' ? c : c.path))) {
    const { readRegressionManifest } = await import(pathToFileURL(join(path, 'tools', 'testing', 'regression-gate.mjs')).href);
    const { manifest, problems } = readRegressionManifest(path, taskId);
    if (!manifest || problems.length) {
      throw blocked(`Bug task ${taskId} changes code but has no usable regression manifest: ${problems[0] ?? 'missing manifest'}`);
    }
  }

  const nonLocalStages = plan.tests.filter((st) => !LOCAL_STAGE_IDS.has(st.id));
  if (!ids.length && nonLocalStages.length) {
    // 未显式给 --testhub-batch：把确定性候选提交非强制推到不可变候选分支，交 TestHub 跑并拉回批号
    const branch = testhubReleaseBranch(headSha);
    const repo = repoContext(path);
    if (!pushFastForward(repo.root, headSha, `refs/heads/${branch}`)) {
      throw stale(`Cannot fast-forward push candidate branch ${branch} (remote branch exists at a different commit)`);
    }
    const runner = testhubRunner ?? defaultTesthubRunner;
    const runInfo = await runner({
      branch, selectors: plannedSelectors, retainVisualEvidence: (plan.dynamicVisual?.runners ?? []).some((r) => r && (r.count > 0 || r.wholeFile)),
      candidateSha: headSha, targetSha: baseSha, stages: plan.tests, mandatory: plan.regression?.mandatory ?? [],
    });
    ids = [...new Set((runInfo?.batchIds ?? []).map(String))];
    if (!ids.length || runInfo?.code === 3 || runInfo?.code === 124) {
      throw blocked(`TestHub candidate run did not finish cleanly (code=${runInfo?.code}): ${runInfo?.message ?? 'no batch id'}${ids.length ? `；已产生批号 ${ids.join(', ')}，可用 --testhub-batch 核验` : ''}`, { batchIds: ids });
    }
    reused = false;
  }

  const reader = testhubReader ?? (await createDefaultTestHubReader());
  const { mergeRetrySummaries } = await import('../../test-hub/cli.mjs');

  const summaries = [];
  for (const id of ids) {
    const head = await reader.batchSummary(id);
    if (!isObj(head) || head.done !== true || !TERMINAL_BATCH.has(String(head.status))) {
      throw blocked(`TestHub batch ${id} is not in a terminal state (status=${head?.status ?? 'unknown'}); wait for it to finish first`);
    }
    const { meta, units } = await readBatchUnitPages(reader, id);
    summaries.push({ id, status: meta.status ?? head.status, done: true, units });
  }
  const merged = summaries.length ? mergeRetrySummaries(summaries) : { status: 'local-only', units: [] };
  const mergedUnits = Array.isArray(merged.units) ? merged.units : [];
  const needsTestHubUnits = plan.tests.some((st) => !LOCAL_STAGE_IDS.has(st.id));
  if (!mergedUnits.length && needsTestHubUnits) throw blocked(`TestHub batches (${ids.join(', ')}) contain zero units`);

  const caseCache = new Map();
  const phases = [];
  const caseProblems = [];
  const mandatoryByPhase = new Map();
  for (const m of plan.regression?.mandatory ?? []) {
    if (!mandatoryByPhase.has(m.phase)) mandatoryByPhase.set(m.phase, []);
    mandatoryByPhase.get(m.phase).push(m);
  }

  for (const stage of plan.tests) {
    if (LOCAL_STAGE_IDS.has(stage.id)) {
      try {
        await (localStageRunner ?? defaultLocalStageRunner)(path, stage);
        phases.push({ id: stage.id, kind: stage.kind, status: 'passed', tests: [], unexpectedSkips: 0, localCheck: true });
      } catch (error) {
        phases.push({ id: stage.id, kind: stage.kind, status: 'failed', tests: [], unexpectedSkips: 0, localCheck: true });
        caseProblems.push({ code: 1, message: `[${stage.id}] local lightweight/build check failed: ${String(error?.message ?? error).slice(0, 200)}` });
      }
      continue;
    }
    const cov = summarizeStageCoverage(plan, mergedUnits, headSha, stage);
    for (const p of cov.problems) caseProblems.push({ code: p.code, message: `[${stage.id}] ${p.text}` });
    const cases = [];
    let unexpectedSkips = 0;
    if (cov.matched.length) {
      const isBuildOrStatic = stage.kind === 'build' || stage.kind === 'static' || stage.id === 'game-typecheck';
      const needsCaseDetail = mandatoryByPhase.has(stage.id);
      const details = await Promise.all(cov.matched.map((u) => readUnitCases(reader, u, caseCache)));
      for (let i = 0; i < cov.matched.length; i++) {
        const u = cov.matched[i];
        const detail = details[i];
        if (detail) {
          cases.push(...detail.cases);
          unexpectedSkips += detail.unexpectedSkips;
          if (detail.casesTruncated) {
            caseProblems.push({ code: 2, message: `[${stage.id}] unit ${u.unitId} casesTruncated=true (truncated cases cannot prove per-case assertions)` });
          }
        } else if (!isBuildOrStatic) {
          const cs = u.caseSummary ?? u.progress ?? null;
          if (needsCaseDetail) {
            caseProblems.push({ code: 2, message: `[${stage.id}] unit ${u.unitId} has no test-results.json per-case detail (mandatory regression cases require it; GA units only report per-file counts, run physical batch with cli.mjs run --prefer physical --test ${fileSetOf(u).join(',')} and pass both batch ids via --testhub-batch)` });
          } else if (!cs || !(cs.total > 0) || (cs.failed ?? 0) > 0) {
            caseProblems.push({ code: 2, message: `[${stage.id}] unit ${u.unitId} lacks detailed test-results.json and reliable passing case counts` });
          }
        }
      }
      if (unexpectedSkips > 0) caseProblems.push({ code: 1, message: `[${stage.id}] has ${unexpectedSkips} unexpected skipped/notRun test cases` });
      phases.push({ id: stage.id, kind: stage.kind, status: 'passed', tests: cases, unexpectedSkips });
    } else {
      phases.push({ id: stage.id, kind: stage.kind, status: 'failed', tests: [], unexpectedSkips: 0 });
    }
  }

  if (caseProblems.length) {
    const maxCode = Math.max(...caseProblems.map((p) => p.code));
    const msg = `TestHub candidate verification failed: ${caseProblems.map((p) => p.message).join('; ').slice(0, 1500)}`;
    if (maxCode === 3) throw stale(msg, { reasons: caseProblems.map((p) => p.message) });
    if (maxCode === 1) throw Object.assign(new Error(msg), { exitCode: 1, reasons: caseProblems.map((p) => p.message) });
    throw blocked(msg, { reasons: caseProblems.map((p) => p.message) });
  }

  const evidence = {
    key: ids.length ? `testhub:${ids.join('+')}` : `testhub-local:${headSha}`,
    source: 'testhub',
    batchIds: ids,
    candidateSha: headSha,
    finishedAt: new Date().toISOString(),
    phases,
    unexpectedSkips: phases.reduce((n, p) => n + (p.unexpectedSkips ?? 0), 0),
  };

  const proof = candidateProof(path, {
    taskId, kind, sourceBaseSha: sourceBaseSha ?? plan.baseSha, headSha, sourceSha, phase,
  }, plan, evidence);

  // 60 号动态视觉：计划选中 runner 时，拉回 TestHub 视觉采集并用原 review-store / 哈希链门禁核对签收
  const expectedRunners = (plan.dynamicVisual?.runners ?? []).filter((r) => r && (r.count > 0 || r.wholeFile));
  if (expectedRunners.length) {
    const visualUnits = mergedUnits.filter((u) => u.visual && u.sha === headSha);
    const badVisual = visualUnits.filter((u) => u.state !== 'passed' || u.started === false);
    if (badVisual.length) {
      throw Object.assign(new Error(`Dynamic visual TestHub units not passed on candidate: ${badVisual.map((u) => `${u.file}#${u.visual?.index}:${u.state}`).join(', ').slice(0, 600)}`), { exitCode: 1 });
    }
    const repo = repoContext(path);
    const cacheBase = join(repo.runtime, 'testhub-visual', headSha);
    mkdirSync(cacheBase, { recursive: true });
    const specs = [];
    for (const u of visualUnits) {
      const pulled = await pullVisualUnitEvidence(reader, u, join(cacheBase, u.unitId), headSha);
      specs.push({ file: u.file, dir: pulled.dir });
    }
    const { dynamicVisualEvidenceProblems } = await import(pathToFileURL(join(path, 'tools', 'testing', 'evidence.mjs')).href);
    const problems = dynamicVisualEvidenceProblems(plan, { dynamicVisual: { specs } }, { root: path });
    if (problems.length) {
      const dirs = [...new Set(specs.map((s) => s.dir))];
      throw blocked(
        `动态视觉 TestHub 采集待签收或未通过核验：${problems.slice(0, 8).join('；')}。请在 1180×820 实看下列采集目录（1×/0.25× 与逐帧），用 npm run visual:review -- --report "<目录>" --case ... --verdict ... 签收后，带同一 --testhub-batch ${ids.join(' --testhub-batch ')} 重新执行 agent:integrate。目录：${dirs.join(' | ')}`,
        { reasons: problems, captureDirs: dirs },
      );
    }
    proof.visualInspection = 'complete';
  }

  return { ...proof, reused, batchIds: ids, testhub: { batches: ids, candidateSha: headSha, mergedStatus: merged.status } };
}

function planSelectors(plan) {
  const out = new Set();
  for (const stage of plan.tests ?? []) for (const s of stageSelectors(stage)) out.add(s);
  return [...out].sort();
}
