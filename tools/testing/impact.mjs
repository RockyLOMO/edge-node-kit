import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, posix, resolve } from 'node:path';
import * as defaultRegistry from './registry.mjs';
import { createProjectRequire, dvSelectionForRoot, loadRegistryForRoot } from './repo-modules.mjs';

const existsSyncSafe = (p) => { try { return existsSync(p); } catch { return false; } };

const { activeDomains, browserHarnessInput, classify, gameE2eSpec, gameUnitTest, gmEntry, ipadViewport, isSafeGitignorePatterns, isSceneSpec, matchesTestDomain, moduleTestMatch, parseOnlyDomains, policyVersion, quarantine, scopeDomains, scopes: supportedScopes, selectTests, serverUnitTest, shell, viteBuildInput } = defaultRegistry;
import { batchGitBlobs, changesFromZ, fingerprint, git, nul, presentWorkspaceFiles, worktreeChanges } from './git.mjs';
import { mandatoryRegressionTests, phaseFor, readRegressionManifest } from './regression-gate.mjs';
import { sha256 } from './regression-evidence.mjs';

// 60 号 §8.1 / §8.2：动态视觉用例的选择规则和清单都只有一份（纯 .mjs，工具链不能 import .ts），
// 由 game-client/tests/dynamic-visual/manifest-source.ts 生成（node tools/testing/update-baselines.mjs dynamic-manifest），dynamicVisualSelection.test.ts 逐字核对，TS 侧（core/planner.ts）和它逐条对拍。
// 按需加载：夹具仓库 / 老分支没有 dynamic-visual 目录，计划里也不出现 dynamicVisual 这一段（证据键和以前一字不差）
let dvSelection = null;
try {
  dvSelection = await import('../../game-client/tests/dynamic-visual/selection.mjs');
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
}

const sourceRoot = /^(?:game-client\/(?:src|tests)\/|game-server\/(?:src|tests)\/|shared\/|tools\/)/;
const productSource = /^(?:game-client\/(?:src|public)\/|game-server\/src\/|shared\/)/;
const toolingTest = /^(?:tools\/(?:testing|agent)\/tests\/.*|test-hub\/tests\/.*)\.test\.mjs$/;
const rootScriptTests = [
  'tools/testing/tests/verification-jobs.test.mjs',
  'tools/testing/tests/verify-options.test.mjs',
];
const moduleFile = /\.(?:[cm]?[jt]sx?)$/;
const routeBoundary = new Set(['game-client/src/main.ts', 'game-client/src/game.ts', 'game-client/src/ui/router.ts', 'game-client/src/ui/shell.ts']);
const sceneAssemblies = new Set([
  'game-client/src/core/scene/mapRegistry.ts',
  'game-client/src/core/scene/actor/npcRuntime.ts',
  'game-client/src/core/service/fourVenuesAdapter.ts',
  'game-client/src/renderers/registry.ts',
]);

async function dependencyLexer(root, dependencyRoot) {
  for (const project of ['game-client', 'game-server', '.']) {
    const candidates = [];
    if (root && existsSyncSafe(join(root, project, 'package.json'))) candidates.push(join(root, project, 'package.json'));
    for (const other of ['game-client', 'game-server', '.']) {
      if (existsSyncSafe(new URL(`../../${other}/package.json`, import.meta.url))) candidates.push(new URL(`../../${other}/package.json`, import.meta.url));
    }
    for (const base of candidates) {
      try {
        const { init, parse } = createRequire(base)('es-module-lexer');
        await init;
        return parse;
      } catch (error) {
        if (error.code !== 'MODULE_NOT_FOUND') throw error;
      }
    }
  }
  if (dependencyRoot) {
    for (const project of ['game-client', 'game-server', '.']) {
      const require = createRequire(resolve(dependencyRoot, project, 'package.json'));
      try {
        const lock = JSON.parse(readFileSync(join(root, project, 'package-lock.json'), 'utf8'));
        const version = lock.packages?.['node_modules/es-module-lexer']?.version;
        const installed = JSON.parse(readFileSync(resolve(dependencyRoot, project, 'node_modules/es-module-lexer/package.json'), 'utf8'));
        if (version !== installed.version) continue;
        const { init, parse } = require('es-module-lexer');
        await init;
        return parse;
      } catch (error) {
        if (!['ENOENT', 'MODULE_NOT_FOUND'].includes(error.code)) throw error;
      }
    }
  }
  throw new Error('es-module-lexer is not installed in game or server');
}

const isSourceModule = (path) => sourceRoot.test(path) && moduleFile.test(path);

function readGitSources(root, revision, paths) {
  const blobs = batchGitBlobs(root, revision, paths.filter(isSourceModule));
  return (path) => blobs.get(path)?.toString('utf8') ?? git(root, ['show', revision + ':' + path]);
}

function graphFor(read, files, parse, resolveErrors, forwarded) {
  const graph = new Map();
  const names = new Set(files);
  for (const importer of files) {
    if (!isSourceModule(importer)) continue;
    try {
      const code = read(importer);
      const [references] = parse(code, importer);
      for (const reference of references) {
        const specifier = reference.n;
        if (reference.d === -2) continue;
        // Type-only consumers are covered by the typecheck for the touched project.
        if (/^(?:import|export)\s+type\b/.test(code.slice(reference.ss, reference.s))) continue;
        if (typeof specifier !== 'string') {
          if (reference.d >= 0) resolveErrors.add(importer + ': dynamic import');
          continue;
        }
        if (!specifier.startsWith('.')) {
          if (/^(?:@\/|#|~\/|\/src\/)/.test(specifier)) resolveErrors.add(importer + ': ' + specifier);
          continue;
        }
        const base = posix.normalize(posix.join(posix.dirname(importer), specifier.split(/[?#]/, 1)[0]));
        const inferred = base.replace(/\.(?:mjs|js|cjs)$/, (extension) => ({ '.js': '.ts', '.mjs': '.mts', '.cjs': '.cts' })[extension]);
        const target = [base, inferred, ...['.ts', '.tsx', '.mjs', '.js', '.json', '.css', '.svg', '/index.ts', '/index.js'].map((suffix) => base + suffix)]
          .find((candidate) => names.has(candidate));
        if (!target) {
          resolveErrors.add(importer + ': ' + specifier);
          continue;
        }
        if (!graph.has(target)) graph.set(target, new Set());
        graph.get(target).add(importer);
        if (/^export\s/.test(code.slice(reference.ss, reference.s))) {
          if (!forwarded.has(target)) forwarded.set(target, new Set());
          forwarded.get(target).add(importer);
        }
      }
    } catch (error) {
      resolveErrors.add(importer + ': ' + error.message);
    }
  }
  return graph;
}

function unionChanges(entries) {
  const byPath = new Map();
  for (const entry of entries) {
    const key = (entry.oldPath ?? '') + '\0' + entry.path;
    if (!byPath.has(key)) byPath.set(key, entry);
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path, 'en'));
}

function changedExports(parse, before, after) {
  const declarations = (code) => {
    const exports = parse(code)[1].toReversed();
    const byName = new Map();
    let end = code.length;
    let declaration = '';
    for (const { ss, n } of exports) {
      if (ss < end) declaration = code.slice(ss, end).trim();
      byName.set(n, declaration);
      end = ss;
    }
    return byName;
  };
  const old = declarations(before);
  const next = declarations(after);
  return [...new Set([...old.keys(), ...next.keys()])].filter((name) => old.get(name) !== next.get(name));
}

function supportSamples(callers, origin, changedNames, read, parse, reg = defaultRegistry, dvSel = dvSelection) {
  const ordered = callers.toSorted((a, b) => supportRank(a, reg, dvSel) - supportRank(b, reg, dvSel));
  const sampled = new Set();
  for (const name of changedNames) {
    const match = ordered.find((path) => {
      const code = read(path);
      return parse(code)[0].some(({ n, ss, se }) => {
        if (!n?.startsWith('.')) return false;
        const target = posix.normalize(posix.join(posix.dirname(path), n));
        if (origin !== target && origin !== target + '.ts') return false;
        // Only score named imports, without treating aliases or comments as actual exported names.
        const names = code.slice(ss, se).match(/\{([^}]+)\}/)?.[1];
        return names?.split(',').some((entry) => entry.trim().split(/\s+/)[0] === name);
      });
    });
    if (match) sampled.add(match);
  }
  return sampled.size ? [...sampled] : ordered.slice(0, 1);
}

function supportRank(path, reg = defaultRegistry, dvSel = dvSelection) {
  let rank = reg.scopeDomains(path).includes('legacy') ? 1 : 0;
  if (reg.quarantine.tests.some(({ file }) => path === file)) rank += 2;
  if (dvSel?.isDynamicVisualSpec(path)) rank += 4;
  return rank;
}

/**
 * 强制回归集合（46 号 §8.3）：regressionTaskId 指到的任务的清单，校验后逐条列出（phase 是它该并进的那个阶段）。
 * 清单缺失或有问题时记进 problems，由调用方挡住这一轮，不悄悄少跑。没有给任务 id 时返回 null，计划和以前一字不差。
 * revision 给了（--head 的历史计划）就读那个提交里的清单。
 */
function regressionSet(root, regressionTaskId, revision = null) {
  const ids = [...new Set((Array.isArray(regressionTaskId) ? regressionTaskId : regressionTaskId ? [regressionTaskId] : []).map(String))];
  if (!ids.length) return null;
  const manifests = [];
  const mandatory = [];
  const problems = [];
  for (const taskId of ids) {
    const { path, manifest, digest, problems: found } = readRegressionManifest(root, taskId, { revision });
    if (!manifest || found.length) {
      problems.push(...found);
      continue;
    }
    manifests.push({ taskId, path, digest });
    for (const entry of mandatoryRegressionTests(manifest)) mandatory.push({ ...entry, taskId, phase: phaseFor(entry.runner, entry.file) });
  }
  return {
    taskIds: ids,
    ...(ids.length === 1 ? { taskId: ids[0] } : {}),
    manifests,
    manifestDigest: manifests.length === 1 ? manifests[0].digest
      : manifests.length ? sha256(JSON.stringify(manifests.map(({ taskId, digest }) => [taskId, digest]))) : null,
    mandatory,
    selftest: mandatory.some((entry) => entry.runner === 'selftest'),
    problems,
  };
}

/**
 * 60 号 §8.1 / §8.2 的动态视觉增量选择：读 game-client/tests/dynamic-visual/manifest.json（纯 .mjs 的 selection.mjs，
 * 不 import 任何 .ts），把本次改动映射到受影响的 case 和 runner 文件。
 *
 * - 没有清单（夹具仓库、老分支）返回 null：计划里不出现 dynamicVisual 这一段，证据键和以前一字不差；
 * - 清单过期（场景 / adapter / 协议源文件改了没重新生成）或结构不对：返回 stale + problems，计划 BLOCKED——
 *   宁可挡住也不按一份对不上的清单选 case；
 * - 选中了 case（selected / full-matrix）时，按 case 选择的 runner 文件以选择为准：count > 0 的必须进计划，
 *   count 为 0 的不进（让它跑全部 case 等于绕过增量选择；wholeFile 的冒烟规格照旧由域规则整份决定）；
 * - 每个选中的 runner 带这一趟的输入指纹（声明的依赖文件的内容指纹）：审阅记录按它绑定，依赖一变签收即失效。
 *   声明的依赖文件没了（删除 / 改名）指纹算不出来，记进 problems 挡住这一轮。
 * --head 的历史计划从那个提交里读清单（git show），不算输入指纹（历史计划只看不跑）。
 */
export function dynamicVisualPlan(root, opts = {}) {
  return dynamicVisualPlanWith(root, defaultRegistry, dvSelection, opts);
}

function dynamicVisualPlanWith(root, reg, dvSel, {
  changedFiles, historical = false, headSha = null, full = false, coverage = 'domain',
} = {}) {
  if (!dvSel) return null;
  const { browserHarnessInput, viteBuildInput, classify, activeDomains } = reg;
  const index = dvSel.readCaseIndex(root, historical ? { read: (rel) => git(root, ['show', headSha + ':' + rel]) } : {});
  if (index === null) return null;
  if (index.stale) return { stale: true, problems: index.problems, indexDigest: index.digest ?? null };
  if (!full) {
    // Playwright config controls the test runner, never the game build. Keep either
    // side of a rename if it still touches a real visual dependency.
    const nonVisual = (path) => path && (browserHarnessInput.test(path) || path === 'game-client/gm/index.html'
      || (coverage === 'focused' && viteBuildInput.test(path)));
    changedFiles = changedFiles.flatMap((entry) => {
      if (nonVisual(entry.path)) return entry.oldPath && !nonVisual(entry.oldPath) ? [{ path: entry.oldPath, status: 'D' }] : [];
      if (nonVisual(entry.oldPath)) return [{ ...entry, oldPath: undefined, status: 'A' }];
      return [entry];
    });
  }
  let selection = dvSel.resolveDynamicSelection(changedFiles, index.manifest);
  if (full) {
    selection = {
      ...selection, outcome: 'full-matrix', reason: 'explicit-full-plan', fullFallback: false,
      caseIds: index.manifest.cases.map(({ caseId }) => caseId),
    };
  } else if (selection.fullFallback) {
    // Ordinary tests and nonvisual product changes have their own coverage. Only dependencies
    // named by the visual manifest, visual framework code and render/motion changes can expand it.
    const homePetChange = /^game-client\/src\/(?:activities\/(?:home\/)?room(?:Editor|Simulation)\.ts|core\/scene\/(?:actor\/)?surfaceAttachment\.ts|renderers\/(?:home\/)?roomScene\.ts)$/;
    const homePetPaths = new Set(selection.paths.filter(({ kind, path }) => (
      (kind === 'shared' || kind === 'unknown-production') && homePetChange.test(path)
    )).map(({ path }) => path));
    const worldTimeInput = /^game-client\/src\/core\/(?:(?:gm\/)?gmClock\.ts$|scene\/(?:worldClock|worldSchedule)\.ts$|service\/serviceClocks\.ts$|(?:scene\/)?clock\/)/;
    const visualPaths = new Set(selection.paths.filter(({ kind, path }) => (
      !homePetPaths.has(path) && path !== 'game-client/tests/dynamic-visual/manifest.json' && (
      ['declared', 'scenario-source', 'framework-core'].includes(kind)
      || (kind === 'shared' && !worldTimeInput.test(path))
      || (kind === 'build-config' && /^(?:game-client\/|package|\.gitignore$)/.test(path))
      || (/^(?:game-client\/src\/(?:renderers\/|ui\/scene\/)|game-client\/tests\/dynamic-visual\/)/.test(path)
        && !(classify(path)?.domains ?? []).some((domain) => domain !== 'home' && activeDomains.includes(domain)))
      )
    )).map(({ path }) => path));
    selection = dvSel.resolveDynamicSelection(
      changedFiles.filter(({ path, oldPath }) => visualPaths.has(path) || visualPaths.has(oldPath)),
      index.manifest,
    );
    if (!selection.fullFallback && homePetPaths.size > 0) {
      const picked = new Set(selection.caseIds);
      for (const { domain, caseId } of index.manifest.cases) {
        if (domain === 'home' || domain === 'pet' || domain === 'movement') picked.add(caseId);
      }
      selection = { ...selection, outcome: 'selected', reason: 'home-pet-and-trajectory-coverage', caseIds: [...picked] };
    }
  }
  if (!full && !selection.fullFallback) {
    const reached = new Set(selection.paths.flatMap(({ caseIds }) => caseIds));
    const retained = new Set(selection.caseIds.filter((id) => !reached.has(id)));
    for (const { path, caseIds } of selection.paths) {
      const localMap = /^game-client\/src\/core\/scene\/(?:(?:bank|bus_company|hair_salon|town)\/)?(?:bankSceneDef|busCompanySceneDef|beautyMap|townSceneDef|townLayout|townProps)\.ts$/.test(path);
      const exact = localMap ? index.manifest.cases.filter(({ dependencies }) => dependencies.includes(path)) : [];
      for (const caseId of exact.length ? exact.map((entry) => entry.caseId) : caseIds) retained.add(caseId);
    }
    selection = { ...selection, caseIds: selection.caseIds.filter((id) => retained.has(id)) };
  }
  const affectedCaseCount = selection.caseIds.length;
  if (!full && coverage === 'focused') {
    const wanted = new Set(selection.caseIds);
    const groups = new Map();
    const precise = new Set();
    for (const entry of selection.paths) {
      const hit = new Set(entry.caseIds);
      for (const scenario of ['doc55.garments', 'doc55.garments.lab']) {
        const cases = index.manifest.cases.filter((candidate) => candidate.scenario === scenario);
        const matched = cases.filter(({ caseId }) => hit.has(caseId));
        if (matched.length < cases.length) for (const { caseId } of matched) precise.add(caseId);
      }
    }
    for (const entry of index.manifest.cases) {
      if (!wanted.has(entry.caseId)) continue;
      if (entry.scenario !== 'doc55.garments' && entry.scenario !== 'doc55.garments.lab') continue;
      const group = entry.scenario + ':' + entry.caseId.replace(/\.(?:up|down|left|right)$/, '');
      if (group.endsWith(':' + entry.caseId)) continue;
      // Specific dependency hits use their complete set of directions. For broad shared
      // dependency changes, sample one direction per outfit, body type, gait and runner.
      const cases = groups.get(group) ?? [];
      cases.push(entry.caseId);
      groups.set(group, cases);
    }
    let directionIndex = 0;
    for (const cases of groups.values()) {
      if (cases.length < 4 || cases.some((id) => precise.has(id))) continue;
      const retained = cases[directionIndex++ % cases.length];
      for (const caseId of cases) if (caseId !== retained) wanted.delete(caseId);
    }
    selection = { ...selection, caseIds: selection.caseIds.filter((id) => wanted.has(id)) };
  }
  const planned = dvSel.planDynamicRunners(selection, index.manifest);
  const casesSelected = selection.outcome === 'selected' || selection.outcome === 'full-matrix';
  const problems = [];
  const runners = planned.runners.map((runner) => {
    if (runner.wholeFile || !runner.count || historical) return runner;
    try {
      return { ...runner, inputFingerprint: dvSel.visualInputFingerprint(dvSel.runnerDependencies(runner, index.manifest), root) };
    } catch (error) {
      problems.push(`dynamic visual runner ${runner.file}: ${error.message}`);
      return runner;
    }
  });
  return {
    stale: false,
    problems,
    indexDigest: index.digest,
    sourcesDigest: index.sourcesDigest,
    protocolVersion: index.manifest.protocolVersion,
    outcome: selection.outcome,
    reason: selection.reason,
    fullFallback: selection.fullFallback,
    caseIds: selection.caseIds,
    caseCount: selection.caseIds.length,
    affectedCaseCount,
    sampled: selection.caseIds.length < affectedCaseCount,
    casesSelected,
    deletedDependencies: selection.deletedDependencies,
    matrixSourcesChanged: selection.matrixSourcesChanged,
    runners,
    notApplicable: planned.notApplicable,
    // 证据键的动态段：选中哪些 case、怎么分片、清单摘要。清单或选择一变键就变（evidence.mjs 的 evidenceKey）
    selectionKey: dvSel.dynamicSelectionKey({ indexDigest: index.digest, runners }),
  };
}

/** 按 case 选择的 runner 文件（e2e spec 或 vitest 文件）的调整：count > 0 的进、count 0 的出，保持排序 */
function adjustSelectedFiles(files, runners, kind) {
  const perCase = new Map(runners.filter((runner) => runner.kind === kind && !runner.wholeFile).map((runner) => [runner.file, runner]));
  const out = files.filter((file) => !perCase.has(file) || perCase.get(file).count > 0);
  for (const [file, runner] of perCase) if (runner.count > 0 && !out.includes(file)) out.push(file);
  return out.sort();
}

/**
 * `--only` 下的动态视觉：文件被筛出计划的 runner 连同它的 case 一起退出选择，证据键的动态段按剩下的 runner 重算。
 * 留在 runners 里会被 evidence.mjs 当成「选中了却没有采集」；一个都没筛掉时原样返回（证据键和以前一字不差）。
 * keep(file) 回答「这个文件还在计划里」。受影响 case 的总数（affectedCaseCount）是这次改动的事实，不因为筛掉而变。
 */
export function restrictDynamicVisual(dynamic, keep) {
  if (!dynamic || dynamic.stale) return dynamic;
  const runners = dynamic.runners.filter((runner) => keep(runner.file));
  if (runners.length === dynamic.runners.length) return dynamic;
  // 跑不了的 case（没有绑定 spec 或单测文件的）原样留在选择里，和没筛时的记账口径一致
  const running = new Set(runners.flatMap((runner) => runner.caseIds ?? []));
  const unreachable = new Set(dynamic.notApplicable);
  const caseIds = dynamic.caseIds.filter((id) => running.has(id) || unreachable.has(id));
  return {
    ...dynamic,
    runners,
    caseIds,
    caseCount: caseIds.length,
    sampled: caseIds.length < dynamic.affectedCaseCount,
    selectionKey: dvSelection.dynamicSelectionKey({ indexDigest: dynamic.indexDigest, runners }),
  };
}

function inspectGitignoreEntry(root, entry, { baseSha, headSha, historical }) {
  const path = entry.path;
  if (!/(?:^|\/)\.gitignore$/.test(path)) return null;
  if (!/^(?:(?:game-client|game-server)\/)?\.gitignore$/.test(path)) {
    return { safe: false, reason: 'nested gitignore affects source/test/asset discovery' };
  }
  const status = String(entry.status ?? '').toUpperCase();
  if (status === 'D' || status.startsWith('R') || status.startsWith('C')) {
    return { safe: false, reason: 'gitignore deleted or renamed' };
  }
  const patterns = [];
  if (status === '?') {
    const raw = historical ? '' : readFileSync(join(root, path), 'utf8');
    patterns.push(...raw.split(/\r?\n/));
  } else {
    const diffArgs = historical
      ? ['diff', '--no-ext-diff', '--unified=0', baseSha, headSha, '--', path]
      : ['diff', '--no-ext-diff', '--unified=0', baseSha, '--', path];
    let diffText = '';
    try {
      diffText = git(root, diffArgs);
    } catch {
      return { safe: false, reason: 'unable to diff gitignore' };
    }
    if (!diffText && status === 'A') {
      const raw = historical ? git(root, ['show', headSha + ':' + path]) : readFileSync(join(root, path), 'utf8');
      patterns.push(...raw.split(/\r?\n/));
    } else {
      for (const line of diffText.split(/\r?\n/)) {
        if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) continue;
        if (line.startsWith('+') || line.startsWith('-')) patterns.push(line.slice(1));
      }
    }
  }
  if (!isSafeGitignorePatterns(patterns)) {
    return { safe: false, reason: 'gitignore rule may affect tests, production inputs, or asset visibility' };
  }
  // 额外核对：已跟踪的工作区源码 / 测试 / 资源没有因忽略规则改变而变成被忽略态
  try {
    const trackedIgnored = git(root, ['ls-files', '-c', '-i', '--exclude-standard', '--', 'game-client/src', 'game-client/public', 'game-client/tests', 'game-server/src', 'game-server/tests', 'shared', 'tools', 'scripts']).trim();
    if (trackedIgnored) return { safe: false, reason: 'gitignore ignores tracked project files' };
  } catch {
    return { safe: false, reason: 'unable to verify ignored workspace files' };
  }
  return { safe: true, reason: 'gitignore touches only non-runtime temp/build directories' };
}

export async function createPlan({
  root = process.cwd(), base, head, taskId = null, level, scopes = [], only = [], regressionTaskId = null, coverage = 'focused',
  dependencyRoot, changePaths, incrementalBase,
} = {}) {
  if (coverage !== 'focused' && coverage !== 'domain') throw new Error('Coverage must be focused or domain');
  const reg = await loadRegistryForRoot(root);
  const dvSel = await dvSelectionForRoot(root);
  const { activeDomains, browserHarnessInput, classify, gameE2eSpec, gameUnitTest, gmEntry, ipadViewport, isSceneSpec, matchesTestDomain, moduleTestMatch, parseOnlyDomains, policyVersion, quarantine, scopeDomains, scopes: supportedScopes, selectTests, serverUnitTest, shell, viteBuildInput } = reg;
  root = resolve(git(root, ['rev-parse', '--show-toplevel']).trim());
  const headSha = git(root, ['rev-parse', '--verify', (head ?? 'HEAD') + '^{commit}']).trim();
  const historical = !!head && headSha !== git(root, ['rev-parse', 'HEAD']).trim();
  const workspaceFingerprint = fingerprint(root, headSha, historical);
  const baseSha = base
    ? git(root, ['rev-parse', '--verify', base + '^{commit}']).trim()
    : git(root, ['merge-base', 'refs/remotes/origin/main', headSha]).trim();
  if (!baseSha) throw new Error('A trustworthy comparison base is required');
  const requestedLevel = level === undefined ? 0 : Number(String(level).replace(/^T/i, ''));
  if (!Number.isInteger(requestedLevel) || requestedLevel < 0 || requestedLevel > 4) throw new Error('Level must be T0–T4');
  const requestedScopes = Array.isArray(scopes) ? scopes : [scopes];
  for (const scope of requestedScopes) if (!supportedScopes.includes(scope)) throw new Error('Unknown scope: ' + scope);
  const requestedOnly = parseOnlyDomains(only);
  const gateScopes = [...new Set(requestedScopes)];
  const changesAgainst = (sha) => [
    ...(historical ? [] : worktreeChanges(root, sha)),
    ...(historical ? [] : changesFromZ(git(root, ['diff', '--cached', '--name-status', '-z', '--find-renames', sha, '--']))),
    ...changesFromZ(git(root, ['diff', '--name-status', '-z', '--find-renames', sha, headSha, '--'])),
  ];
  const selectedPaths = changePaths ? new Set(changePaths) : null;
  const batchChanges = unionChanges(changesAgainst(baseSha))
    .filter(({ path, oldPath }) => !selectedPaths || selectedPaths.has(path) || selectedPaths.has(oldPath));
  const changedFiles = incrementalBase && incrementalBase !== baseSha
    ? unionChanges([...batchChanges, ...changesAgainst(incrementalBase)]) : batchChanges;
  const oldFiles = nul(git(root, ['ls-tree', '-r', '--name-only', '-z', baseSha]));
  const files = historical
    ? nul(git(root, ['ls-tree', '-r', '--name-only', '-z', headSha])).sort()
    : presentWorkspaceFiles(root);
  const repoId = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
  const reasons = [];
  const unmapped = new Set();
  const unresolved = new Set();
  const domains = new Set();
  const wideDomains = new Set();
  const changedTests = new Set();
  let impactLevel = 0;
  let voiceCheckRequired = false;
  let docs = false;
  let tooling = false;
  let browserCheck = false;
  let broad = false;
  let sourceChanged = false;
  let sampledSupport = false;

  const gitignoreResults = new Map();
  for (const entry of changedFiles) {
    const res = inspectGitignoreEntry(root, entry, { baseSha, headSha, historical });
    if (res) gitignoreResults.set(entry.path, res);
  }
  const annotatedChanges = changedFiles.map((entry) => {
    const res = gitignoreResults.get(entry.path);
    return res ? { ...entry, gitignoreSafe: res.safe } : entry;
  });

  const changed = new Set(changedFiles.flatMap(({ path, oldPath }) => oldPath ? [oldPath, path] : [path]));
  const scriptChanges = new Set();
  for (const { path, status } of changedFiles) {
    if (status !== 'M' || !/^(?:(?:game-client|game-server)\/)?package\.json$/.test(path)) continue;
    try {
      const oldPackage = JSON.parse(git(root, ['show', baseSha + ':' + path]));
      const newPackage = JSON.parse(historical
        ? git(root, ['show', headSha + ':' + path]) : readFileSync(join(root, path), 'utf8'));
      const { scripts: oldScripts = {}, ...oldRest } = oldPackage;
      const { scripts: newScripts = {}, ...newRest } = newPackage;
      const scripts = [...new Set([...Object.keys(oldScripts), ...Object.keys(newScripts)])]
        .filter((key) => oldScripts[key] !== newScripts[key]);
      const devOnly = scripts.every((key) => ['dev', 'preview'].includes(key));
      if (scripts.length && JSON.stringify(oldRest) === JSON.stringify(newRest) && (path === 'package.json' || devOnly)) scriptChanges.add(path);
    } catch { /* Missing or malformed build metadata uses the broad build classification. */ }
  }
  // Pure test-file exclusions are checked by the regular typecheck. They do not
  // change the compiler options or the tested product's visual dependency graph.
  let testExclusionsOnly = false;
  const tsconfig = 'game-client/tsconfig.json';
  if (changedFiles.some(({ path, status, oldPath }) => path === tsconfig && status === 'M' && !oldPath)) {
    try {
      const previous = JSON.parse(git(root, ['show', baseSha + ':' + tsconfig]));
      const current = JSON.parse(historical
        ? git(root, ['show', headSha + ':' + tsconfig]) : readFileSync(join(root, tsconfig), 'utf8'));
      const configObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
      if (!configObject(previous) || !configObject(current)) throw new TypeError('Expected a tsconfig object');
      const { exclude: oldExclude = [], ...oldConfig } = previous;
      const { exclude: newExclude = [], ...newConfig } = current;
      const validExcludes = paths => Array.isArray(paths) && paths.every(pattern => typeof pattern === 'string');
      if (validExcludes(oldExclude) && validExcludes(newExclude) && JSON.stringify(oldConfig) === JSON.stringify(newConfig)) {
        const changedPatterns = [
          ...oldExclude.filter(pattern => !newExclude.includes(pattern)),
          ...newExclude.filter(pattern => !oldExclude.includes(pattern)),
        ];
        testExclusionsOnly = changedPatterns.length > 0
          && changedPatterns.every(pattern => /^tests\/(?:[\w-]+\/)*[\w.-]+$/.test(pattern)
            && !pattern.split('/').some(segment => segment === '.' || segment === '..'));
      }
    } catch { /* Unknown or malformed config stays on ordinary visual selection. */ }
  }
  const visited = new Set();
  const affected = new Set();
  const isTest = (path) => gameUnitTest.test(path) || gameE2eSpec.test(path) || serverUnitTest.test(path);
  const dependencyOrigin = (path) => sourceRoot.test(path) && !isTest(path) && !browserHarnessInput.test(path);
  function account(path, reason, dependency = false) {
    affected.add(path);
    const gi = gitignoreResults.get(path);
    const entry = scriptChanges.has(path)
      ? path === 'package.json' ? { level: 1, tooling: true } : { level: 1, domains: [path.startsWith('game-client/') ? 'core' : 'server'], targeted: true, test: true }
      : classify(path, { coverage, ...(gi ? { safeGitignore: gi.safe } : {}) });
    if (!entry) {
      unmapped.add(path);
      reasons.push({ path, reason: (gi?.reason ? gi.reason + ': ' : 'Unmapped path: ') + reason, level: 'T3' });
      impactLevel = Math.max(impactLevel, 3);
      return;
    }
    if (entry.test && !dependency) changedTests.add(path);
    if (!dependency || !entry.test) {
      impactLevel = Math.max(impactLevel, entry.level);
      for (const domain of entry.domains ?? []) {
        domains.add(domain);
        if (!entry.targeted && !entry.test) wideDomains.add(domain);
      }
    }
    voiceCheckRequired ||= !!entry.voice;
    docs ||= !!entry.docs;
    if (!dependency) {
      tooling ||= !!entry.tooling;
      browserCheck ||= !!entry.browserCheck;
      broad ||= !!entry.broad && (coverage === 'domain' || !shell.test(path));
      sourceChanged ||= !entry.test && (entry.domains?.length ?? 0) > 0;
    }
    reasons.push({ path, reason: entry.frozen ? 'Frozen scope' : gi ? gi.reason : reason, level: 'T' + entry.level, domains: entry.domains ?? [] });
  }
  for (const path of changed) account(path, 'Git change');

  if (requestedLevel < 4 && !requestedScopes.includes('all') && [...changed].some(dependencyOrigin)) {
    const resolveErrors = new Set();
    try {
      const parse = await dependencyLexer(root, dependencyRoot);
      const forwarded = new Map();
      const readWorktree = (path) => readFileSync(join(root, path), 'utf8');
      const readCurrent = historical ? readGitSources(root, headSha, files) : readWorktree;
      const next = graphFor(readCurrent, files, parse, resolveErrors, forwarded);
      const readBase = readGitSources(root, baseSha, historical ? oldFiles : oldFiles.filter((path) => changed.has(path)));
      const prior = graphFor((path) => changed.has(path) || historical ? readBase(path) : readWorktree(path),
        oldFiles, parse, resolveErrors, forwarded);
      for (const origin of changed) {
        if (!dependencyOrigin(origin)) continue;
        const pending = [origin];
        const related = new Set(pending);
        const isTool = origin.startsWith('tools/');
        const testSupport = /^(?:game-client|game-server)\/tests\//.test(origin);
        const originDomains = classify(origin, { coverage })?.domains ?? [];
        const localScene = originDomains.length === 1 && activeDomains.includes(originDomains[0]);
        for (let index = 0; index < pending.length; index++) {
          const from = pending[index];
          const callers = new Set([...(next.get(from) ?? []), ...(prior.get(from) ?? [])]);
          for (const caller of callers) {
            // Scene dispatch wiring imports all scenes. Keep traversal on the side that owns the code.
            if (routeBoundary.has(caller) || related.has(caller) || caller.startsWith('tools/') !== isTool
                || (localScene && sceneAssemblies.has(caller))) continue;
            related.add(caller);
            if (!testSupport && !changed.has(caller) && !visited.has(caller)) {
              account(caller, 'Imports ' + from, true);
              visited.add(caller);
            }
            // Follow explicit re-exports in focused; indirect business callers are covered
            // by targeted integration specs or by domain verification.
            if (isTool || testSupport || forwarded.get(from)?.has(caller)
                || (coverage === 'domain' && (!caller.includes('/tests/') || !productSource.test(origin)))) pending.push(caller);
          }
        }
        if (testSupport) {
          let changedNames = [];
          if (coverage === 'focused' && files.includes(origin) && oldFiles.includes(origin)) {
            try {
              changedNames = changedExports(parse, readBase(origin), readCurrent(origin));
            } catch { /* A helper without identifiable named exports uses a representative consumer. */ }
          }
          for (const pattern of [gameUnitTest, gameE2eSpec, serverUnitTest]) {
            const callers = files.filter((path) => related.has(path) && pattern.test(path) && !classify(path)?.frozen);
            const samples = coverage === 'focused' ? supportSamples(callers, origin, changedNames, readCurrent, parse, reg, dvSel) : callers;
            sampledSupport ||= callers.length > samples.length;
            for (const caller of samples) {
              account(caller, 'Uses test support ' + origin, true);
              if (serverUnitTest.test(caller)) domains.add('server');
              else for (const domain of scopeDomains(caller)) domains.add(domain);
            }
          }
        }
      }
    } catch (error) {
      resolveErrors.add('Dependency scan unavailable: ' + error.message);
    }
    for (const failed of resolveErrors) {
      // An unrelated importer with a computed import does not widen every verification plan.
      const importer = failed.split(': ', 1)[0];
      if (!affected.has(importer) && !failed.startsWith('Dependency scan unavailable: ')) continue;
      if (importer.includes('/tests/')) continue;
      unresolved.add(failed);
      impactLevel = Math.max(impactLevel, 3);
      reasons.push({ reason: 'Import resolution incomplete: ' + failed, level: 'T3' });
    }
  }

  const functional = [...domains].filter((domain) => activeDomains.includes(domain));
  if (functional.length > 1) impactLevel = Math.max(impactLevel, 2);
  for (const scope of gateScopes) {
    if (scope === 'all') impactLevel = 4;
    else if (scope === 'active') impactLevel = Math.max(impactLevel, 3);
    else impactLevel = Math.max(impactLevel, 1);
    if (scope !== 'all' && scope !== 'active') domains.add(scope);
    reasons.push({ reason: 'Explicit scope: ' + scope });
  }
  if (domains.has('integration') || activeDomains.filter((domain) => domains.has(domain)).length > 1) {
    impactLevel = Math.max(impactLevel, 2);
  }
  impactLevel = Math.max(impactLevel, requestedLevel);
  const allActive = broad || requestedLevel >= 3 || requestedScopes.includes('active') || impactLevel === 4;
  if (allActive) for (const domain of [...activeDomains, 'core', 'integration']) { domains.add(domain); wideDomains.add(domain); }
  if (impactLevel === 4) {
    for (const domain of ['platform', 'legacy', 'server']) domains.add(domain);
    voiceCheckRequired = true;
    docs = true;
  }
  const checks = selectTests({
    level: impactLevel, domains, files, changedTests, coverage, sourceChanged: sourceChanged || allActive,
    wideDomains, changedInputs: changed, moduleInputs: coverage === 'focused' ? changed : undefined,
    // 外壳模块自己被改时按全量处理；否则「改动 + 调用方」里去掉外壳（所有场景都经过它，拿它判断等于全选）。
    affected: coverage === 'domain' && [...changed].some((path) => shell.test(path)) ? 'all' : affected,
    forced: new Set([...gateScopes, ...(allActive ? activeDomains : [])]),
  });
  const regression = regressionSet(root, regressionTaskId, historical ? headSha : null);
  const dynamicInputs = annotatedChanges.filter(({ path }) => !scriptChanges.has(path) && !(testExclusionsOnly && path === tsconfig));
  let dynamic = dynamicVisualPlanWith(root, reg, dvSel, { changedFiles: dynamicInputs, historical, headSha, full: impactLevel === 4, coverage });
  if (dynamic && !dynamic.stale) {
    checks.e2e = adjustSelectedFiles(checks.e2e, dynamic.runners, 'e2e');
    checks.gameUnit = adjustSelectedFiles(checks.gameUnit, dynamic.runners, 'unit');
  }
  if (regression) {
    // 强制回归的文件并进各自的阶段（去重，保持文件顺序）：影响图没选中的也跑，诊断 scope 缩不掉它
    for (const [id, list] of [['game-unit', checks.gameUnit], ['server-unit', checks.serverUnit], ['game-e2e', checks.e2e]]) {
      for (const entry of regression.mandatory) if (entry.phase === id && !list.includes(entry.file)) list.push(entry.file);
      list.sort();
    }
  }
  // --only：三个测试阶段只留点名的域和强制回归的文件，被筛掉的如实记进 deferred（带 only 标记，和隔离分开）
  const needsGameBuild = checks.e2e.length > 0 || impactLevel === 4 || [...changed].some((path) => viteBuildInput.test(path) || gmEntry.test(path));
  const outsideOnly = new Set();
  if (requestedOnly.length) {
    const kept = new Set(requestedOnly);
    const shrink = (list) => {
      for (let index = list.length - 1; index >= 0; index--) {
        const file = list[index];
        if ((regression?.mandatory ?? []).some((entry) => entry.file === file) || matchesTestDomain(file, kept)) continue;
        outsideOnly.add(file);
        list.splice(index, 1);
      }
    };
    shrink(checks.gameUnit);
    shrink(checks.serverUnit);
    shrink(checks.e2e);
    // 文件被筛掉的动态视觉 runner 连同它的 case 一起退出选择
    if (dynamic && !dynamic.stale) dynamic = restrictDynamicVisual(dynamic, (file) => !outsideOnly.has(file));
  }
  checks.quarantined = quarantine.tests.filter((entry) => checks.e2e.includes(entry.file));
  const hasBrowser = checks.e2e.length > 0;
  const gameTypecheck = impactLevel >= 1 && [...domains].some((domain) => domain !== 'server');
  const serverRequired = hasBrowser || domains.has('server');
  const buildRequired = needsGameBuild;
  const selected = [];
  const registeredToolTests = files.filter((path) => toolingTest.test(path));
  const selectedToolTests = new Set(registeredToolTests.filter((path) => affected.has(path)
    || (scriptChanges.has('package.json') && rootScriptTests.includes(path))
    || [...changed].some((input) => moduleTestMatch(input, path))));
  for (const entry of regression?.mandatory ?? []) {
    if (entry.phase === 'tooling') selectedToolTests.add(entry.file);
  }
  if (docs) selected.push({ id: 'docs', kind: 'static' });
  // tooling 带 kind selftest 时逐条报告 node:test 的用例（regression-evidence.mjs 的 reporter），门禁要知道强制用例每一条的结果
  if (impactLevel === 4) {
    selected.push({ id: 'browser-check', kind: 'static' }, { id: 'tooling', kind: regression?.selftest ? 'selftest' : 'static' }, { id: 'skills', kind: 'static' });
  } else {
    if (browserCheck) selected.push({ id: 'browser-check', kind: 'static' });
    if (tooling || regression?.selftest) {
      if (selectedToolTests.size > 0) selected.push({ id: 'tooling', kind: 'selftest', files: [...selectedToolTests].sort() });
    }
  }
  if (voiceCheckRequired) selected.push({ id: 'voice', kind: 'static' });
  if (checks.gameUnit.length) selected.push({ id: 'game-unit', kind: 'unit', files: checks.gameUnit });
  if (checks.serverUnit.length) selected.push({ id: 'server-unit', kind: 'unit', files: checks.serverUnit });
  if (domains.has('server')) selected.push({ id: impactLevel === 4 ? 'server-build' : 'server-typecheck', kind: 'build' });
  if (buildRequired || gameTypecheck) selected.push({ id: buildRequired ? 'game-build' : 'game-typecheck', kind: 'build' });
  if (hasBrowser) selected.push({ id: 'game-e2e', kind: 'e2e', viewport: ipadViewport, files: checks.e2e });
  const blocked = [];
  const untestedTooling = tooling && !selected.some(({ id }) => id === 'tooling');
  if (impactLevel >= 1 && selected.length === 0 && !untestedTooling) blocked.push('Changed scope has no registered validation');
  // --only 之后只有点名的场景还要求有独立入口规格：被筛出去的场景不该再把计划挡住
  const sceneInPlan = (domain) => domains.has(domain) && (!requestedOnly.length || requestedOnly.includes(domain));
  if ((sourceChanged || wideDomains.size > 0 || allActive || gateScopes.length > 0)
      && activeDomains.some((domain) => sceneInPlan(domain) && !checks.e2e.some((path) => isSceneSpec(path, domain)))) {
    blocked.push('A selected scene lacks its standalone iPad entry');
  }
  if (impactLevel !== 4 && unmapped.size > 0) blocked.push('Unmapped verification inputs: ' + [...unmapped].join(', '));

  if (!historical && fingerprint(root) !== workspaceFingerprint) throw new Error('Worktree contents changed while planning verification');
  return {
    schemaVersion: 1, policyVersion, root, taskId, repoId, baseSha, headSha, historical,
    workspaceFingerprint, changedFiles, impactReasons: reasons,
    level: 'T' + impactLevel, coverage, domains: [...domains].sort(), viewports: hasBrowser ? [ipadViewport] : [],
    needsWiderRegression: wideDomains.size > 0 || sampledSupport || !!dynamic?.sampled,
    tests: selected, buildRequired, voiceCheckRequired, serverRequired,
    // --only home,supermarket：这份计划只验证点名的域。没有 --only 的计划没有这个字段，计划和证据键和以前一字不差
    ...(requestedOnly.length ? { only: requestedOnly } : {}),
    // 46 号 §8.3：带了回归任务才有这一段（强制集合和清单摘要也进证据键，见 evidenceKey）
    ...(regression ? { regression } : {}),
    // 60 号 §8.1 / §8.2：仓库里有动态视觉清单就有这一段（选中的 case、runner、分片、输入指纹、证据键的动态段）；
    // 没有清单的老分支 / 夹具仓库没有这一段，证据键和以前一字不差
    ...(dynamic ? { dynamicVisual: dynamic } : {}),
    estimatedCost: { unitFiles: checks.gameUnit.length + checks.serverUnit.length, e2eFiles: checks.e2e.length, seconds: null },
    unmapped: [...unmapped, ...unresolved].sort(),
    deferred: [
      ...(untestedTooling ? [{ phase: 'tooling', reason: 'No targeted tooling test matches the changed path' }] : []),
      ...checks.quarantined.map((entry) => ({
        test: entry.file + ' :: ' + entry.title, reason: 'Quarantined (' + entry.reason + '); on main: ' + entry.onMain,
      })),
      { viewport: 'pc', files: checks.frozenFiles, reason: 'PC device acceptance frozen' },
      { viewport: 'phone', testTag: '@frozen-device', reason: 'Phone device acceptance frozen' },
      { viewport: 'ipad-device', reason: 'Browser emulation only; physical Safari and audio require device access' },
      // --only 筛掉的测试：没有跑，也不算通过；这次改动自己改过的测试带 changed
      ...[...outsideOnly].sort().map((file) => ({
        test: file,
        ...(changedTests.has(file) ? { changed: true } : {}),
        only: true,
        reason: 'Outside --only ' + requestedOnly.join(',') + ': not run in this restricted verification',
      })),
    ],
    notApplicable: hasBrowser ? [] : [{ id: 'game-e2e', reason: 'No browser scope from current changes' }],
    blocked: [
      ...blocked,
      ...(regression?.problems ?? []),
      // 60 号 §8.2：清单过期（场景 / adapter / 协议源文件改了没重新生成）或声明的依赖消失了，这一轮挡住，
      // 重新生成清单（node tools/testing/update-baselines.mjs dynamic-manifest，见 manifest-source.ts 头注）再跑
      ...(dynamic?.stale ? dynamic.problems : []),
      ...(dynamic && !dynamic.stale ? dynamic.problems : []),
    ],
  };
}
