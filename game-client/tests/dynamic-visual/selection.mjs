/**
 * 60 号 §8.1 / §8.2 的动态视觉用例索引与增量选择：纯 Node、零依赖，工具链（tools/testing/*）和 TypeScript 侧
 * （core/planner.ts、e2e/domains/dynamicVisual.ts）共用这一份——仓库的工具链不能 import .ts，而选择规则只能有一条。
 *
 * 这里有三样东西：
 * 1. 仓库形状的知识和选择规则本身（resolveDynamicSelection）：哪些路径是文档 / 非输入 / 构建配置 / 框架核心 / 公共生产模块，
 *    怎么按 case 和场景声明的 dependencies 命中。core/planner.ts 的 resolveAffectedCases 不再自己实现，而是把索引整理成
 *    这里的输入再调用（game-client/tests/unit/rendering/dynamicVisualSelection.test.ts 在几百组改动上逐项核对两边一致）；
 * 2. 用例清单 manifest.json 的读写与过期核对（readCaseIndex / buildCaseManifest / sourcesDigestOf）：清单由
 *    game-client/tests/dynamic-visual/manifest-source.ts 从真实场景生成（重录：node tools/testing/update-baselines.mjs dynamic-manifest），测试默认只核对不过期；
 *    场景、adapter、框架协议这些源文件一改，摘要就对不上，计划就 BLOCKED，直到重新生成；
 * 3. 把选中的 case 交给 spec 的合同（shardCases / planDynamicRunners / dynamicSelectionKey / specKey）和 case 输入指纹
 *    （visualInputFingerprint）：e2e/domains/dynamicVisual.ts 的读取端和 runner.mjs 的写入端用的是同一个字段名和同一条分片规则。
 *
 * 规则（和 core/planner.ts 原来的一样，保守，永不悄悄空选）：
 * - 空改动 / 纯文档 / 非输入 → 不选，outcome 明说；
 * - 命中 case 或场景声明的依赖 → 那些 case（场景级依赖 = 该场景全部 case，并记进 matrixSourcesChanged）；
 * - 没命中却在生产 / 测试 / 构建 / 框架核心路径下 → 全量，reason 说明类别；
 * - 命中却一个 case 都没有（声明它的场景没 case）→ 全量。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 和 core/types.ts 的 PROTOCOL_VERSION / POLICY_VERSION 必须相同（dynamicVisualSelection.test.ts 逐字核对）；协议升了这里也要升 */
export const PROTOCOL_VERSION = '60.2.0';
export const POLICY_VERSION = '60.2.0';

export const MANIFEST_PATH = 'game-client/tests/dynamic-visual/manifest.json';
export const MANIFEST_SCHEMA = 1;
export const SELECTION_SCHEMA = 1;
/** runner.mjs 写给 e2e 的两样东西：选择文件（JSON 路径）和证据根目录（稳定位置，按工作区指纹分目录） */
export const PLAN_ENV = 'E2E_DYNAMIC_VISUAL_PLAN';
export const ROOT_ENV = 'E2E_DYNAMIC_VISUAL_ROOT';
/** 一个 e2e spec 默认切成几片（case 下标 mod 片数）；每个 runner 可以在清单里自己声明 shardCount */
export const DEFAULT_SHARD_COUNT = 3;
/** 清单里登记的 runner 种类：e2e（Playwright，在浏览器里采集）或 unit（纯 Node 的 vitest，不采集） */
export const RUNNER_KINDS = Object.freeze(['e2e', 'unit']);
export const RUNNER_MODES = Object.freeze(['lab', 'scene', 'node']);

// ---------------------------------------------------------------------------
// 路径归类（仓库形状的知识；和原来 core/planner.ts 里的同一段逐字一致）
// ---------------------------------------------------------------------------

export function normalizePath(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim();
}

function isPureDocPath(p) {
  const lower = p.toLowerCase();
  return lower.startsWith('docs/') || lower.endsWith('.md') || lower.endsWith('.txt') || lower === 'readme' || lower === 'changelog';
}

/** 不进任何 case 输入的东西：宿主临时数据 / 生成目录、工具链、服务端、CI 配置，以及经验证不影响源/测试/资源的根目录 .gitignore。 */
export const SAFE_GITIGNORE_LINE_PATTERN = /^\/?(?:\.tmp|\.workbuddy|\.codex|\.cursor|\.vscode|\.idea|\.cache|tmp|temp|logs?|coverage|test-results|playwright-report|blob-report|dist|dist-lab|\.vite|\.turbo|\.tsbuildinfo|\*\.log|\*\.tsbuildinfo|Thumbs\.db|\.DS_Store)\/?$/i;

export function isSafeGitignorePatterns(patterns) {
  if (!Array.isArray(patterns)) return false;
  for (const raw of patterns) {
    const clean = String(raw ?? '').trim();
    if (!clean || clean.startsWith('#')) continue;
    if (clean.startsWith('!') || clean.includes('..') || clean.includes('**')) return false;
    if (!SAFE_GITIGNORE_LINE_PATTERN.test(clean)) return false;
  }
  return true;
}

function isHostTempOrGeneratedPath(p) {
  return (
    /^(?:\.workbuddy|\.cursor|\.codex|\.vscode|\.idea|\.tmp|test-results|playwright-report)(?:\/|$)/.test(p) ||
    /^(?:game-client|game-server)\/(?:\.tmp|dist|dist-lab|test-results|playwright-report)(?:\/|$)/.test(p)
  );
}

function isSafeGitignoreChange(p, entry, status) {
  if (!/^(?:(?:game-client|game-server)\/)?\.gitignore$/.test(p)) return false;
  if (status === 'deleted' || status === 'renamed') return false;
  if (entry && typeof entry === 'object') {
    if (entry.gitignoreSafe === true) return true;
    if (Array.isArray(entry.changedPatterns)) return isSafeGitignorePatterns(entry.changedPatterns);
  }
  return false;
}

function isNonInputPath(p, entry, status) {
  return (
    isHostTempOrGeneratedPath(p) ||
    /^(?:tools|game-server|\.github|\.agents|\.claude|\.ai-agents|scripts)\//.test(p) ||
    /^\.gitattributes$/.test(p) ||
    isSafeGitignoreChange(p, entry, status)
  );
}

/** T04 六类路径分类辅助 */
export function classifyDynamicPathCategory(entry, index = null) {
  const path = normalizePath(typeof entry === 'string' ? entry : entry?.path);
  const status = statusOf(entry);
  if (isHostTempOrGeneratedPath(path) || isSafeGitignoreChange(path, entry, status) || /^\.gitattributes$/.test(path) || /^(?:game-server|\.github|\.agents|\.claude|\.ai-agents)\//.test(path)) {
    return 'host-temp-or-generated';
  }
  if (isPureDocPath(path)) return 'pure-docs';
  if (/^(?:tools|scripts)\//.test(path) || isBuildConfigPath(path) || isFrameworkCorePath(path) || isTestPath(path) || /(?:^|\/)\.gitignore$/.test(path)) {
    return 'test-tools-or-config';
  }
  if (index) {
    const hit = (dep) => dep && (path === dep || path.startsWith(`${dep}/`) || dep.startsWith(`${path}/`));
    const declared = (index.scenarios ?? []).some((s) => (s.dependencies ?? []).map(normalizePath).some(hit))
      || (index.cases ?? []).some((c) => (c.dependencies ?? []).map(normalizePath).some(hit));
    if (declared) return 'dynamic-visual-input';
  }
  if (isSharedProductionPath(path)) return 'production-render-or-motion';
  if (isProductionPath(path)) return 'unknown-production';
  return 'unknown-production';
}

/** 构建 / 依赖配置（含可能影响发现或资源可见性的 .gitignore 改动）：变了就可能改变输出，全量 */
function isBuildConfigPath(p) {
  return (
    /(?:^|\/)package(?:-lock)?\.json$/.test(p) ||
    /(?:^|\/)tsconfig[^/]*\.json$/.test(p) ||
    /(?:^|\/)(?:vite|vitest|playwright)\.config\.[cm]?[jt]s$/.test(p) ||
    /(?:^|\/)index\.html$/.test(p) ||
    /(?:^|\/)\.npmrc$/.test(p) ||
    /(?:^|\/)\.nvmrc$/.test(p) ||
    /(?:^|\/)\.gitignore$/.test(p)
  );
}

/** 框架核心（协议、runner、断言、采集、探针、报告）：所有 case 都经过它 */
function isFrameworkCorePath(p) {
  return /^game-client\/tests\/dynamic-visual\/(?:core|assertions|capture|probes|report)\//.test(p);
}

/**
 * 仓库里真实存在的公共生产模块（2026-12-15 核对过路径）：人物 / 衣装 / 宠物渲染、上下肢与步态、动物求解器与骨架、
 * 实际位移与碰撞、几何注册、世界时钟、门与公交仿真。改它们影响的不只是声明了依赖的 case，
 * 所以没被声明的公共模块一律全量；正则兜住同族的新文件。
 */
export const SHARED_PRODUCTION_FILES = Object.freeze([
  'game-client/src/renderers/actor/character.ts',
  'game-client/src/renderers/actor/clothing.ts',
  'game-client/src/renderers/actor/pets.ts',
  'game-client/src/renderers/actor/limbs.ts',
  'game-client/src/renderers/actor/npcs.ts',
  'game-client/src/renderers/actor/humanPresets.ts',
  'game-client/src/core/scene/movement/upperLimb.ts',
  'game-client/src/core/scene/movement/animalSolver.ts',
  'game-client/src/core/scene/movement/actorMovement.ts',
  'game-client/src/core/scene/movement/actorMotion.ts',
  'game-client/src/core/scene/navigation/collision.ts',
  'game-client/src/core/scene/movement/gait.ts',
  'game-client/src/core/scene/navigation/entityGeometry.ts',
  'game-client/src/core/scene/movement/biomechanics.ts',
  'game-client/src/core/scene/movement/footsteps.ts',
  'game-client/src/core/scene/actor/surfaceAttachment.ts',
  'game-client/src/core/scene/navigation/spatialAnchors.ts',
  'game-client/src/core/scene/clock/worldClock.ts',
  'game-client/src/core/scene/interaction/autoDoor.ts',
  'game-client/src/core/scene/bus_company/busSim.ts',
  'game-client/src/core/scene/actor/petSpecies.ts',
  'game-client/src/ui/scene/actor/animalRig.ts',
  'game-client/src/ui/scene/actor/actorPixiRig.ts',
  'game-client/src/ui/scene/actor/actorPoseController.ts',
  'game-client/src/ui/scene/rendering/sceneRenderer.ts',
  'game-client/src/ui/scene/actor/worldActorNode.ts',
  'game-client/src/ui/scene/movement/motionLab.ts',
]);

const SHARED_PRODUCTION_PATTERN = /game-client\/src\/.*\/(?:[^/]*?(?:solver|motion|gait|limb|rig|collision|entityGeometry|biomechanics|clock|footstep|attachment|anchors))\.tsx?$/i;

export function isSharedProductionPath(p) {
  return SHARED_PRODUCTION_FILES.includes(p) || SHARED_PRODUCTION_PATTERN.test(p);
}

function isProductionPath(p) {
  return /^(?:game-client\/(?:src|public|scripts)|shared)\//.test(p);
}

function isTestPath(p) {
  return p.startsWith('game-client/tests/');
}

/** 动态视觉 e2e spec 的命名约定（home.dynamic-visual-base.spec.ts、town.dynamic-visual-door.spec.ts …）；registry.mjs 用它拒绝隔离 */
export const DYNAMIC_SPEC_PATTERN = /(?:^|\/)[^/]*dynamic-visual[^/]*\.spec\.ts$/;
export const isDynamicVisualSpec = (p) => DYNAMIC_SPEC_PATTERN.test(String(p ?? ''));

/** e2e spec 的仓库相对路径 → 证据目录名（去掉 game-client/tests/e2e/ 和 .spec.ts；runner.mjs 和 dynamicVisual.ts 用同一条） */
export function specKey(specPath) {
  return normalizePath(specPath).replace(/^game-client\/tests\/e2e\//, '').replace(/\.spec\.ts$/, '');
}

// ---------------------------------------------------------------------------
// 选择规则
// ---------------------------------------------------------------------------

/** 一条改动：只有路径，或 git name-status 的形态（A/M/D/R + oldPath） */
const statusOf = (entry) => {
  if (typeof entry === 'string') return 'unknown';
  const s = String(entry.status ?? '').toUpperCase();
  if (s === 'A') return 'added';
  if (s === 'D') return 'deleted';
  if (s.startsWith('R')) return 'renamed';
  if (s === 'M') return 'modified';
  return 'unknown';
};

/** 一条改动展开成要核对的路径：改名时新旧都算；对象形态里的 oldPath 带反斜杠也规范化 */
function expandPaths(entry) {
  if (typeof entry === 'string') return [normalizePath(entry)];
  const out = [normalizePath(entry.path)];
  if (entry.oldPath) out.push(normalizePath(entry.oldPath));
  return out;
}

const FULL_MATRIX_REASONS = {
  shared: 'shared-dependency',
  'unknown-production': 'unknown-production-dependency',
  'framework-core': 'framework-core',
  'unknown-test': 'unknown-test-dependency',
  'build-config': 'build-or-config',
  other: 'unknown-path',
};

/**
 * 选出受影响的 case。
 * index 两种形态都认：完整的清单（manifest.json：scenarios[] + cases[]），或 planner.ts 那样的最小视图
 * { scenarios: [{ id, dependencies }], cases: [{ scenario, caseId, dependencies, caseHash? }] }。
 * 返回 outcome / reason / caseIds / caseHashes / paths / unmatched / deletedDependencies / matrixSourcesChanged，字段含义和
 * core/planner.ts 的 AffectedCasesResult 一致（cases 本身由调用方按 caseId 回查）。
 */
export function resolveDynamicSelection(changedPaths, index) {
  const scenarios = Array.isArray(index?.scenarios) ? index.scenarios : [];
  const entries = Array.isArray(index?.cases) ? index.cases : [];
  const scenarioDependencies = new Map(scenarios.map((s) => [s.id, (Array.isArray(s.dependencies) ? s.dependencies : []).map(normalizePath).filter((p) => p.length > 0)]));
  const normalized = (Array.isArray(changedPaths) ? changedPaths : [])
    .flatMap((entry) => expandPaths(entry).map((p) => ({ entry, path: p })))
    .filter(({ path }) => path.length > 0);
  const fullMatrix = (outcome, reason, extra = {}) => ({
    schemaVersion: SELECTION_SCHEMA,
    outcome,
    reason,
    fullFallback: outcome === 'full-matrix',
    caseIds: outcome === 'full-matrix' ? entries.map((e) => e.caseId) : [],
    caseHashes: outcome === 'full-matrix' ? entries.map((e) => e.caseHash ?? null) : [],
    paths: [],
    unmatched: [],
    deletedDependencies: [],
    matrixSourcesChanged: [],
    ...extra,
  });

  if (normalized.length === 0) return fullMatrix('no-changes', 'no-changes');

  const impacts = [];
  const selected = new Set();
  const deletedDependencies = new Set();
  const matrixSourcesChanged = new Set();
  let fullReason;
  let declaredWithoutCases;
  let sawNonInput = false;

  for (const { entry, path } of normalized) {
    const status = statusOf(entry);
    const impact = { path, status, kind: 'other', caseIds: [], scenarioIds: [] };
    impacts.push(impact);
    if (isHostTempOrGeneratedPath(path)) {
      impact.kind = 'non-input';
      sawNonInput = true;
      continue;
    }
    if (isPureDocPath(path)) {
      impact.kind = 'docs';
      continue;
    }
    if (isNonInputPath(path, entry, status)) {
      impact.kind = 'non-input';
      sawNonInput = true;
      continue;
    }
    if (isBuildConfigPath(path)) {
      impact.kind = 'build-config';
      fullReason ??= `${FULL_MATRIX_REASONS['build-config']}:${path}`;
      continue;
    }
    if (isFrameworkCorePath(path)) {
      impact.kind = 'framework-core';
      fullReason ??= `${FULL_MATRIX_REASONS['framework-core']}:${path}`;
      continue;
    }
    // 声明的依赖：文件相同、改动在声明目录之下、或声明的文件在改动的目录之下（整目录改动 / 删除）
    const hit = (dep) => dep.length > 0 && (path === dep || path.startsWith(`${dep}/`) || dep.startsWith(`${path}/`));
    const scenarioHits = new Set();
    const caseHits = new Set();
    for (const [scenarioId, deps] of scenarioDependencies) {
      if (deps.some(hit)) scenarioHits.add(scenarioId);
    }
    for (const e of entries) {
      if ((Array.isArray(e.dependencies) ? e.dependencies : []).map(normalizePath).some(hit)) caseHits.add(e.caseId);
    }
    if (scenarioHits.size > 0 || caseHits.size > 0) {
      // 场景级依赖是矩阵生成器的输入：命中它 = 该场景全部 case 都要跑，并且矩阵本身可能已经变了
      impact.kind = scenarioHits.size > 0 ? 'scenario-source' : 'declared';
      if (scenarioHits.size > 0) matrixSourcesChanged.add(path);
      for (const e of entries) {
        if (caseHits.has(e.caseId) || (impact.kind === 'scenario-source' && scenarioHits.has(e.scenario))) {
          selected.add(e.caseId);
          impact.caseIds.push(e.caseId);
        }
      }
      impact.scenarioIds = [...scenarioHits];
      if (status === 'deleted' || (status === 'renamed' && typeof entry !== 'string' && entry.oldPath && entry.oldPath === path)) {
        deletedDependencies.add(path);
      }
      if (impact.caseIds.length === 0) declaredWithoutCases ??= path;
      continue;
    }
    if (isTestPath(path)) {
      impact.kind = 'unknown-test';
      fullReason ??= `${FULL_MATRIX_REASONS['unknown-test']}:${path}`;
      continue;
    }
    if (isProductionPath(path)) {
      impact.kind = isSharedProductionPath(path) ? 'shared' : 'unknown-production';
      fullReason ??= `${FULL_MATRIX_REASONS[impact.kind]}:${path}`;
      continue;
    }
    impact.kind = 'other';
    fullReason ??= `${FULL_MATRIX_REASONS.other}:${path}`;
  }

  if (fullReason) {
    const unmatched = impacts.filter((p) => p.kind !== 'declared' && p.kind !== 'scenario-source' && p.kind !== 'docs' && p.kind !== 'non-input').map((p) => p.path);
    return fullMatrix('full-matrix', fullReason, {
      paths: impacts,
      unmatched,
      deletedDependencies: [...deletedDependencies],
      matrixSourcesChanged: [...matrixSourcesChanged],
    });
  }
  if (declaredWithoutCases) {
    return fullMatrix('full-matrix', `declared-but-no-cases:${declaredWithoutCases}`, {
      paths: impacts,
      unmatched: [],
      deletedDependencies: [...deletedDependencies],
      matrixSourcesChanged: [...matrixSourcesChanged],
    });
  }
  const caseIds = entries.filter((e) => selected.has(e.caseId)).map((e) => e.caseId);
  if (caseIds.length > 0) {
    return {
      schemaVersion: SELECTION_SCHEMA,
      outcome: 'selected',
      reason: 'dependency-matched',
      fullFallback: false,
      caseIds,
      caseHashes: entries.filter((e) => selected.has(e.caseId)).map((e) => e.caseHash ?? null),
      paths: impacts,
      unmatched: [],
      deletedDependencies: [...deletedDependencies],
      matrixSourcesChanged: [...matrixSourcesChanged],
    };
  }
  return fullMatrix(sawNonInput ? 'non-input' : 'docs-only', sawNonInput ? 'non-input-only' : 'docs-only', { paths: impacts });
}

// ---------------------------------------------------------------------------
// 分片：case 下标 mod 片数。所有分片的并集 = 计划，不重复、不遗漏
// ---------------------------------------------------------------------------

/**
 * 把一组 caseHash（按给出的顺序 = 清单顺序）切成 shardCount 片：第 i 片是下标 ≡ i (mod shardCount) 的那些。
 * 确定性：同一组输入永远得到同一组输出；每片非空当且仅当 case 数 ≥ 片数（片数多于 case 时后面的片为空，并集仍是全部）。
 */
export function shardCases(caseHashes, shardCount = DEFAULT_SHARD_COUNT) {
  const count = Number(shardCount);
  if (!Number.isInteger(count) || count < 1) throw new Error(`shardCount must be a positive integer, got ${String(shardCount)}`);
  const hashes = [...caseHashes];
  const shards = Array.from({ length: count }, () => []);
  hashes.forEach((hash, index) => shards[index % count].push(hash));
  return shards;
}

/** 分片并集核对：返回问题列表（空数组 = 并集等于计划且无重复） */
export function shardCoverage(caseHashes, shards) {
  const flat = shards.flat();
  const problems = [];
  const expected = [...caseHashes];
  if (flat.length !== expected.length) problems.push(`shards hold ${flat.length} case(s) but the plan has ${expected.length}`);
  const seen = new Set();
  for (const hash of flat) {
    if (seen.has(hash)) problems.push(`case ${hash} appears in more than one shard`);
    seen.add(hash);
  }
  for (const hash of expected) if (!seen.has(hash)) problems.push(`planned case ${hash} is in no shard`);
  for (const hash of flat) if (!expected.includes(hash)) problems.push(`shard holds ${hash}, which is not in the plan`);
  return problems;
}

// ---------------------------------------------------------------------------
// 用例清单（manifest.json）：生成、读取、过期核对
// ---------------------------------------------------------------------------

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

/** 文本换行统一成 LF：同一份提交按各台自己的 autocrlf 检出，CRLF / LF 不算差别 */
const toLf = (text) => text.replace(/\r\n/g, '\n');

/** 读一份源文件的内容（清单摘要用）：换行统一成 LF */
function sourceBytes(path) {
  return toLf(readFileSync(path, 'utf8'));
}

/**
 * 清单源文件的摘要：每个源文件（路径 + 内容 SHA-256）按路径排序后串起来再取 SHA-256。read 是文件读取函数
 * （默认读工作区；--head 的历史计划读那个提交里的内容），给生成器和工具链共用同一条规则。
 * 换行在这一层统一成 LF，不管 read 给的是哪种：清单在哪台机器、按哪种换行生成，别的机器读出来都是同一个摘要。
 * 2026-12-16 的教训：以前只靠 read 自己统一，生成器和默认读取都是原样读工作区，本机 LF / CRLF 混着的检出能对上，
 * 测试服整份 CRLF 的检出就把计划判成「清单过期」，三机 verify 的测试服那一段一轮都没跑起来。
 */
export function sourcesDigestOf(paths, read = sourceBytes) {
  const h = createHash('sha256');
  for (const rel of [...paths].sort()) {
    const content = read(rel);
    h.update(rel).update('\0').update(sha256(typeof content === 'string' ? toLf(content) : content)).update('\n');
  }
  return h.digest('hex');
}

/**
 * 由真实场景生成清单。entries 是生成器（Vitest）从 DynamicVisualRegistry 取出的
 * [{ scenario: ScenarioDef 的 id / domain / dependencies, case: CaseDef, caseKey, caseHash }]；runners 是
 * [{ file, kind: 'e2e' | 'unit', runner: 'lab' | 'scene' | 'node', scenarios: [scenarioId], shardCount?, wholeFile? }]。
 * caseKey 只保留哈希（caseHash）：选择和证据都按它绑定；每个 case 的 dependencies 是 case 自己声明的，scenarioDependencies 另列。
 */
export function buildCaseManifest({ runners, entries, sources, protocolVersion = PROTOCOL_VERSION, policyVersion = POLICY_VERSION, read = sourceBytes, generator }) {
  const problems = [];
  const scenarioMap = new Map();
  const cases = [];
  const seenIds = new Set();
  const seenHashes = new Set();
  for (const e of entries) {
    const caseHash = e.caseHash ?? sha256(e.caseKey ?? '');
    const scenario = scenarioMap.get(e.scenario.id);
    if (scenario) {
      if (normalizePath(scenario.domain) !== normalizePath(e.scenario.domain) || JSON.stringify(scenario.dependencies) !== JSON.stringify(e.scenario.dependencies.map(normalizePath))) {
        problems.push(`scenario ${e.scenario.id} is declared twice with different domain / dependencies`);
      }
    } else {
      scenarioMap.set(e.scenario.id, { id: e.scenario.id, domain: e.scenario.domain, dependencies: e.scenario.dependencies.map(normalizePath), caseCount: 0 });
    }
    scenarioMap.get(e.scenario.id).caseCount += 1;
    if (seenIds.has(e.case.id)) problems.push(`duplicate case id ${e.case.id}`);
    if (seenHashes.has(caseHash)) problems.push(`duplicate caseHash ${caseHash} (${e.case.id})`);
    if (!/^[0-9a-f]{64}$/.test(caseHash)) problems.push(`case ${e.case.id}: caseHash must be a 64-hex SHA-256`);
    seenIds.add(e.case.id);
    seenHashes.add(caseHash);
    const bound = runners.filter((r) => !r.wholeFile && r.scenarios.includes(e.scenario.id));
    const spec = bound.find((r) => r.kind === 'e2e')?.file ?? null;
    const unit = bound.find((r) => r.kind === 'unit')?.file ?? null;
    cases.push({
      scenario: e.scenario.id,
      caseId: e.case.id,
      caseHash,
      spec,
      ...(unit ? { unit } : {}),
      domain: e.scenario.domain,
      dependencies: e.case.dependencies.map(normalizePath),
      timeline: { kind: e.case.timeline.kind, ...(e.case.timeline.sampleMode ? { sampleMode: e.case.timeline.sampleMode } : {}), ...(e.case.timeline.phases !== undefined ? { phases: e.case.timeline.phases } : {}), minFrames: e.case.timeline.minFrames },
    });
  }
  const runnerOut = runners.map((r) => ({
    file: normalizePath(r.file),
    kind: r.kind,
    runner: r.runner,
    scenarios: [...r.scenarios],
    ...(!r.wholeFile ? { shardCount: r.shardCount ?? DEFAULT_SHARD_COUNT } : {}),
    ...(r.wholeFile ? { wholeFile: true } : {}),
  }));
  for (const r of runnerOut) {
    if (!RUNNER_KINDS.includes(r.kind)) problems.push(`runner ${r.file}: kind must be one of ${RUNNER_KINDS.join(' | ')}`);
    if (!RUNNER_MODES.includes(r.runner)) problems.push(`runner ${r.file}: runner must be one of ${RUNNER_MODES.join(' | ')}`);
    for (const id of r.scenarios) if (!scenarioMap.has(id)) problems.push(`runner ${r.file} binds scenario ${id}, which has no case`);
    if (!r.wholeFile && (r.kind === 'e2e') && !isDynamicVisualSpec(r.file)) problems.push(`runner ${r.file}: an e2e dynamic visual spec must match ${DYNAMIC_SPEC_PATTERN}`);
    if (r.wholeFile && r.kind !== 'e2e') problems.push(`runner ${r.file}: only an e2e spec can be whole-file`);
  }
  for (const c of cases) {
    if (!c.spec && !c.unit) problems.push(`case ${c.caseId} (scenario ${c.scenario}) has no runner: bind a spec or a unit file in the generator`);
  }
  // 顺序：case 和场景保持登记顺序（和 core/planner.ts 的依赖索引同一个顺序，分片按这个顺序轮转），runner 按表里的顺序；
  // 依赖、源文件按路径排序——重新生成时 git diff 只显示真实变化
  const manifest = {
    schemaVersion: MANIFEST_SCHEMA,
    generator,
    protocolVersion,
    policyVersion,
    sources: [...sources].sort(),
    sourcesDigest: sourcesDigestOf(sources, read),
    scenarios: [...scenarioMap.values()].map((s) => ({ ...s, dependencies: [...s.dependencies].sort() })),
    runners: runnerOut,
    cases: cases.map((c) => ({ ...c, dependencies: [...c.dependencies].sort() })),
    totals: { cases: cases.length },
  };
  return { manifest, problems };
}

/** 清单序列化文本：稳定的键顺序 + 2 空格缩进 + 结尾换行（重新生成时 git diff 只显示真实变化） */
export const serializeCaseManifest = (manifest) => `${JSON.stringify(manifest, null, 2)}\n`;

/**
 * 读清单并核对过不过期。没有清单（夹具仓库、老分支）返回 null；清单在但有问题返回 stale + problems：
 * 结构不对、schema / 协议 / 策略版本和这里的常量不一样、源文件摘要对不上（场景 / adapter / 协议改了，清单没重新生成）。
 * read(rel) → 文本：默认读工作区（root 下）；--head 的历史计划传 (rel) => git(root, ['show', head + ':' + rel])。
 */
export function readCaseIndex(root, { read = null } = {}) {
  const file = join(root, MANIFEST_PATH);
  const loader = read ?? ((rel) => {
    const p = join(root, rel);
    return existsSync(p) ? readFileSync(p, 'utf8') : null;
  });
  const problems = [];
  let text = null;
  try {
    text = loader(MANIFEST_PATH);
  } catch (error) {
    if (/does not exist|exists on disk|fatal: path/i.test(error.message)) return null;
    throw error;
  }
  if (text === null || text === undefined) return null;
  let manifest = null;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    return { path: file, manifest: null, stale: true, problems: [`${MANIFEST_PATH} is not valid JSON: ${error.message}`] };
  }
  if (manifest?.schemaVersion !== MANIFEST_SCHEMA) problems.push(`${MANIFEST_PATH}: schemaVersion ${String(manifest?.schemaVersion)} is not ${MANIFEST_SCHEMA}`);
  if (manifest?.protocolVersion !== PROTOCOL_VERSION) problems.push(`${MANIFEST_PATH}: protocolVersion ${String(manifest?.protocolVersion)} differs from the tooling's ${PROTOCOL_VERSION}`);
  if (manifest?.policyVersion !== POLICY_VERSION) problems.push(`${MANIFEST_PATH}: policyVersion ${String(manifest?.policyVersion)} differs from the tooling's ${POLICY_VERSION}`);
  if (!Array.isArray(manifest?.cases) || !Array.isArray(manifest?.scenarios) || !Array.isArray(manifest?.runners) || !Array.isArray(manifest?.sources)) {
    problems.push(`${MANIFEST_PATH}: needs cases[], scenarios[], runners[] and sources[]`);
    return { path: file, manifest, stale: true, problems };
  }
  let digest = null;
  try {
    digest = sourcesDigestOf(manifest.sources, (rel) => {
      const content = loader(rel);
      if (content === null || content === undefined) throw new Error(`source ${rel} does not exist`);
      return content;
    });
    if (digest !== manifest.sourcesDigest) {
      problems.push(`${MANIFEST_PATH} is stale: scenarios / adapters / protocol sources changed since it was generated (sourcesDigest ${String(manifest.sourcesDigest).slice(0, 12)} → ${digest.slice(0, 12)})`);
    }
  } catch (error) {
    problems.push(`${MANIFEST_PATH}: cannot verify its sources: ${error.message}`);
  }
  // 清单文本自己的摘要同理（证据键里带着它）：也按 LF 算，同一条提交在哪种检出上都是同一个值
  return { path: file, manifest, digest: sha256(toLf(text)), sourcesDigest: digest, stale: problems.length > 0, problems };
}

// ---------------------------------------------------------------------------
// 把选择落到 runner：哪些文件因此要跑、跑哪些 case、切几片
// ---------------------------------------------------------------------------

/**
 * 选择 + 清单 → 每个 runner 要跑什么。只有「按 case 选择」的 runner（非 wholeFile）在这里得到 case 清单；
 * wholeFile 的 e2e spec（基线冒烟规格，case 写在 spec 里）不按 case 选，照旧由 registry 的域规则决定跑不跑。
 * outcome 是 docs-only / non-input / no-changes 时每个 runner 都是 0 个 case。
 */
export function planDynamicRunners(selection, manifest) {
  const selected = new Set(selection.caseIds ?? []);
  const runners = [];
  const notApplicable = [];
  for (const r of manifest.runners) {
    if (r.wholeFile) {
      runners.push({ file: r.file, kind: r.kind, runner: r.runner, scenarios: [...r.scenarios], wholeFile: true, count: 0, cases: [], shards: [] });
      continue;
    }
    const cases = manifest.cases.filter((c) => (c.spec === r.file || c.unit === r.file) && selected.has(c.caseId));
    const hashes = cases.map((c) => c.caseHash);
    runners.push({
      file: r.file,
      kind: r.kind,
      runner: r.runner,
      scenarios: [...r.scenarios],
      wholeFile: false,
      count: hashes.length,
      cases: hashes,
      // e2e 按分片交给 Playwright 的几个 test；unit 文件（vitest）整体跑它绑定的场景
      shardCount: r.kind === 'e2e' ? r.shardCount ?? DEFAULT_SHARD_COUNT : 1,
      shards: r.kind === 'e2e' ? shardCases(hashes, r.shardCount ?? DEFAULT_SHARD_COUNT) : hashes.length ? [hashes] : [],
      caseIds: cases.map((c) => c.caseId),
    });
  }
  for (const c of manifest.cases) {
    if (selected.has(c.caseId) && !c.spec && !c.unit) notApplicable.push(c.caseId);
  }
  return { runners, notApplicable };
}

/** 一个 runner 选中的 case 所依赖的全部仓库路径（case 级 ∪ 场景级，去重排序）：算这一趟输入指纹用 */
export function runnerDependencies(runner, manifest) {
  const selected = new Set(runner.caseIds ?? []);
  const scenarioDeps = new Map(manifest.scenarios.map((s) => [s.id, s.dependencies]));
  const out = new Set();
  for (const c of manifest.cases) {
    if (!selected.has(c.caseId)) continue;
    for (const d of c.dependencies) out.add(d);
    for (const d of scenarioDeps.get(c.scenario) ?? []) out.add(d);
  }
  return [...out].sort();
}

/**
 * runner.mjs 写进运行目录、经 E2E_DYNAMIC_VISUAL_PLAN 交给 e2e 的选择文件。只有「按 case 选中、且选中数 > 0」的 e2e runner
 * 才有条目（没有条目的 spec 跑它的全部 case——永远不把空选择交给 spec）；每个条目带这一趟的输入指纹（runners[i].inputFingerprint，
 * impact.mjs 按 runnerDependencies 算），spec 把它交给 VisualRun.open，审阅记录就和声明的输入绑在一起。
 */
export function buildDynamicVisualPlan({ indexDigest, runId, head, workspaceFingerprint, artifactsRoot, runners, protocolVersion = PROTOCOL_VERSION, policyVersion = POLICY_VERSION }) {
  const out = {};
  for (const r of runners) {
    if (r.kind !== 'e2e' || r.wholeFile || !r.count) continue;
    const problems = shardCoverage(r.cases, r.shards);
    if (problems.length) throw new Error(`dynamic visual plan for ${r.file}: ${problems.join('; ')}`);
    out[r.file] = {
      runner: r.runner,
      scenarios: [...r.scenarios],
      shardCount: r.shardCount,
      cases: [...r.cases],
      shards: r.shards.map((shard) => [...shard]),
      inputFingerprint: r.inputFingerprint,
    };
  }
  return { schemaVersion: SELECTION_SCHEMA, protocolVersion, policyVersion, indexDigest, runId, head, workspaceFingerprint, artifactsRoot, runners: out };
}

/** 证据键里动态视觉那一段的输入：协议 / 策略 / 清单摘要 / 选中的 case / 每个 runner 的分片。清单或选择一变，键就变 */
export function dynamicSelectionKey({ indexDigest, protocolVersion = PROTOCOL_VERSION, policyVersion = POLICY_VERSION, runners }) {
  return sha256(JSON.stringify({
    schemaVersion: SELECTION_SCHEMA,
    protocolVersion,
    policyVersion,
    indexDigest: indexDigest ?? null,
    runners: (runners ?? []).map((r) => [r.file, r.kind, r.wholeFile ? 'whole' : r.shardCount, r.cases]),
  }));
}

// ---------------------------------------------------------------------------
// case 输入指纹（和 e2e/domains/dynamicVisual.ts 的 visualInputFingerprint 同一条规则，这里是不依赖 .ts 的那一份）
// ---------------------------------------------------------------------------

/**
 * 这一案证据依赖的输入文件的内容指纹（依赖路径相对仓库根）：按路径排序，每个文件取内容 SHA-256（换行统一成 LF），
 * 串起来再取 SHA-256。文件不存在直接报错，不静默跳过——声明了的依赖没了，清单就该重新生成。
 */
export function visualInputFingerprint(dependencies, repoRoot) {
  const hash = createHash('sha256');
  for (const rel of [...dependencies].sort()) {
    const file = join(repoRoot, rel);
    if (!existsSync(file)) throw new Error(`dependency "${rel}" does not exist under ${repoRoot}`);
    hash.update(rel).update('\0').update(sha256(sourceBytes(file))).update('\n');
  }
  return hash.digest('hex');
}

export { sha256 };
