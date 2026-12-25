import { ASSERTION_PROBES } from '../assertions/index.js';
import { computeCaseKey, type ScenarioDef } from './registry.js';
import { normalizePath, resolveDynamicSelection, type DynamicSelection, type PathImpact, type PathKind, type SelectionOutcome } from '../selection.mjs';
import type { CaseDef, SubjectKind } from './types.js';

/**
 * 用例规划（60 号 §8.1）：把场景登记成的 case 展开成矩阵，按改动的生产路径选出受影响的 case，
 * 并校验「选中的并集 = 计划」。
 *
 * 选择规则只有一条，写在纯 Node 的 ../selection.mjs（工具链的 verify:plan / impact / evidence 也用它）：这里的
 * resolveAffectedCases 只是把依赖索引整理成它要的形状、再按 caseId 把 CaseDef 找回来。
 * game-client/tests/unit/rendering/dynamicVisualSelection.test.ts 在几百组改动上核对这条路径和直接调用 selection.mjs 的结果逐项一致。
 */
export { normalizePath, SHARED_PRODUCTION_FILES, isSharedProductionPath } from '../selection.mjs';
export type { PathKind, PathImpact, SelectionOutcome };

export interface CaseFilter {
  domain?: string;
  subjectKind?: SubjectKind;
  actionId?: string;
  adapterId?: string;
  scenarioId?: string;
}

export interface CaseIndexEntry {
  scenarioId: string;
  domain: string;
  case: CaseDef;
  caseKey: string;
  /** 场景级依赖 ∪ case 级依赖（规范化后的仓库相对路径） */
  dependencies: readonly string[];
}

export interface DependencyIndex {
  readonly entries: readonly CaseIndexEntry[];
  /** 场景 id → 场景级依赖（矩阵生成器的输入：目录、物种行为表、渲染资源……） */
  readonly scenarioDependencies: ReadonlyMap<string, readonly string[]>;
  readonly byCase: ReadonlyMap<string, CaseIndexEntry>;
}

/** 把登记好的场景展开成依赖索引；顺序 = 登记顺序，稳定 */
export function buildDependencyIndex(scenarios: Iterable<ScenarioDef>): DependencyIndex {
  const entries: CaseIndexEntry[] = [];
  const scenarioDependencies = new Map<string, readonly string[]>();
  const byCase = new Map<string, CaseIndexEntry>();
  for (const scenario of scenarios) {
    const scenarioDeps = scenario.dependencies.map(normalizePath).filter((p) => p.length > 0);
    scenarioDependencies.set(scenario.id, scenarioDeps);
    for (const c of scenario.cases) {
      const caseDeps = c.dependencies.map(normalizePath).filter((p) => p.length > 0);
      const entry: CaseIndexEntry = {
        scenarioId: scenario.id,
        domain: scenario.domain,
        case: c,
        caseKey: computeCaseKey(c).caseKey,
        dependencies: Array.from(new Set([...scenarioDeps, ...caseDeps])),
      };
      entries.push(entry);
      byCase.set(c.id, entry);
    }
  }
  return { entries, scenarioDependencies, byCase };
}

export function expandCases(index: DependencyIndex, filter: CaseFilter = {}): readonly CaseDef[] {
  const out: CaseDef[] = [];
  for (const entry of index.entries) {
    if (filter.domain && entry.domain !== filter.domain) continue;
    if (filter.scenarioId && entry.scenarioId !== filter.scenarioId) continue;
    if (filter.subjectKind && entry.case.subject.kind !== filter.subjectKind) continue;
    if (filter.actionId && entry.case.actionId !== filter.actionId) continue;
    if (filter.adapterId && entry.case.adapterId !== filter.adapterId) continue;
    out.push(entry.case);
  }
  return out;
}

/** 一条改动：只有路径，或 git name-status 的形态（A/M/D/R + oldPath） */
export type ChangeEntry = string | { path: string; status?: string; oldPath?: string };

export interface AffectedCasesResult {
  outcome: SelectionOutcome;
  cases: readonly CaseDef[];
  caseIds: readonly string[];
  reason: string;
  fullFallback: boolean;
  /** 每条改动各自的归类与命中，审查计划时能看出为什么选了这些 */
  paths: readonly PathImpact[];
  /** 没有任何声明覆盖、于是保守全量的路径 */
  unmatched: readonly string[];
  /** 被删除（D / R 的旧路径）的声明依赖：依赖它的 case 必跑，并且这些 case 的定义已失效，要重新登记 */
  deletedDependencies: readonly string[];
  /** 场景级依赖被改：矩阵可能新增 / 删减了主体或动作，索引必须从重新生成的场景重建后再比 */
  matrixSourcesChanged: readonly string[];
  /** selection.mjs 的原始结果（caseHash 一并带着，工具链按它绑定证据） */
  selection: DynamicSelection;
}

/**
 * 选出受影响的 case：规则在 ../selection.mjs（文档 / 非输入不选；命中声明的依赖选那些 case；没命中的生产 / 测试 /
 * 构建 / 框架核心路径全量；声明了却一个 case 都没有也全量）。这里只负责把索引交过去、把 caseId 换回 CaseDef。
 */
export function resolveAffectedCases(changedPaths: readonly ChangeEntry[], index: DependencyIndex): AffectedCasesResult {
  const selection: DynamicSelection = resolveDynamicSelection(changedPaths, {
    scenarios: [...index.scenarioDependencies].map(([id, dependencies]) => ({ id, dependencies: [...dependencies] })),
    cases: index.entries.map((entry) => ({ scenario: entry.scenarioId, caseId: entry.case.id, dependencies: [...entry.case.dependencies] })),
  });
  const wanted = new Set(selection.caseIds);
  const cases = index.entries.filter((entry) => wanted.has(entry.case.id)).map((entry) => entry.case);
  return {
    outcome: selection.outcome,
    cases,
    caseIds: cases.map((c) => c.id),
    reason: selection.reason,
    fullFallback: selection.fullFallback,
    paths: selection.paths,
    unmatched: selection.unmatched,
    deletedDependencies: selection.deletedDependencies,
    matrixSourcesChanged: selection.matrixSourcesChanged,
    selection,
  };
}

export interface CoverageResult {
  ok: boolean;
  required: number;
  selected: number;
  /** 计划里有、选中的并集里没有的 caseKey */
  missing: readonly string[];
  /** 选中了但计划里没有的 caseKey */
  unexpected: readonly string[];
  /** 重复出现的 caseKey（计划内重复或跨分片重复） */
  duplicates: readonly string[];
  problems: readonly string[];
}

export class CoverageError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`Dynamic visual coverage is invalid:\n- ${problems.join('\n- ')}`);
    this.name = 'CoverageError';
    this.problems = problems;
  }
}

function keyOf(item: CaseDef | string): string {
  return typeof item === 'string' ? item : computeCaseKey(item).caseKey;
}

function duplicatesOf(keys: readonly string[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const k of keys) {
    if (seen.has(k)) dup.add(k);
    seen.add(k);
  }
  return [...dup];
}

/** 计划与选中并集的一致性：无重复 caseKey、并集 = 计划、空选择是错误。不抛错，问题逐条列出 */
export function validateCoverage(
  required: readonly (CaseDef | string)[],
  selected: readonly (CaseDef | string)[],
): CoverageResult {
  const problems: string[] = [];
  const requiredKeys = required.map(keyOf);
  const selectedKeys = selected.map(keyOf);
  const requiredDup = duplicatesOf(requiredKeys);
  const selectedDup = duplicatesOf(selectedKeys);
  if (requiredKeys.length === 0) problems.push('the plan is empty: nothing to cover');
  if (requiredDup.length > 0) problems.push(`duplicate caseKey in the plan: ${requiredDup.join(', ')}`);
  if (selectedKeys.length === 0) problems.push('the selection is empty: no case would run');
  if (selectedDup.length > 0) problems.push(`duplicate caseKey in the selection (a case appears in more than one shard): ${selectedDup.join(', ')}`);
  const requiredSet = new Set(requiredKeys);
  const selectedSet = new Set(selectedKeys);
  const missing = requiredKeys.filter((k) => !selectedSet.has(k));
  const unexpected = selectedKeys.filter((k) => !requiredSet.has(k));
  if (missing.length > 0) problems.push(`${missing.length} planned case(s) not selected: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''}`);
  if (unexpected.length > 0) problems.push(`${unexpected.length} selected case(s) are not in the plan: ${unexpected.slice(0, 5).join(', ')}${unexpected.length > 5 ? ', …' : ''}`);
  return {
    ok: problems.length === 0,
    required: requiredKeys.length,
    selected: selectedKeys.length,
    missing,
    unexpected,
    duplicates: [...new Set([...requiredDup, ...selectedDup])],
    problems,
  };
}

/** validateCoverage 的抛错形态：给 runner / distribute / aggregate 在跑之前拦住 */
export function assertCoverage(required: readonly (CaseDef | string)[], selected: readonly (CaseDef | string)[]): CoverageResult {
  const result = validateCoverage(required, selected);
  if (!result.ok) throw new CoverageError(result.problems);
  return result;
}

/** 一条断言需要的探针（给 registry 的登记校验和工具侧的报告用） */
export function probesFor(assertionId: string): readonly string[] {
  return ASSERTION_PROBES.get(assertionId) ?? [];
}
