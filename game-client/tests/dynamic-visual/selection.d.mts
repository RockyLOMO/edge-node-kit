/**
 * selection.mjs 的类型声明（TypeScript 侧 core/planner.ts 和 e2e/domains/dynamicVisual.ts 经它使用同一份选择规则）。
 * 逻辑只在 .mjs 里；这里只补类型。
 */

export const PROTOCOL_VERSION: string;
export const POLICY_VERSION: string;
export const MANIFEST_PATH: string;
export const MANIFEST_SCHEMA: number;
export const SELECTION_SCHEMA: number;
export const PLAN_ENV: string;
export const ROOT_ENV: string;
export const DEFAULT_SHARD_COUNT: number;
export const RUNNER_KINDS: readonly RunnerKind[];
export const RUNNER_MODES: readonly RunnerMode[];

export type RunnerKind = 'e2e' | 'unit';
export type RunnerMode = 'lab' | 'scene' | 'node';
export type ChangeEntry =
  | string
  | { path: string; status?: string; oldPath?: string; gitignoreSafe?: boolean; changedPatterns?: readonly string[] };
export type PathKind =
  | 'declared'
  | 'scenario-source'
  | 'shared'
  | 'unknown-production'
  | 'framework-core'
  | 'unknown-test'
  | 'build-config'
  | 'non-input'
  | 'docs'
  | 'other';
export type SelectionOutcome = 'no-changes' | 'docs-only' | 'non-input' | 'selected' | 'full-matrix';

export interface PathImpact {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'unknown';
  kind: PathKind;
  caseIds: string[];
  scenarioIds: string[];
}

/** 选择规则的最小输入（planner.ts 把依赖索引整理成这个形状） */
export interface SelectionIndex {
  readonly scenarios: ReadonlyArray<{ readonly id: string; readonly dependencies: readonly string[] }>;
  readonly cases: ReadonlyArray<{ readonly scenario: string; readonly caseId: string; readonly dependencies: readonly string[]; readonly caseHash?: string }>;
}

export interface DynamicSelection {
  readonly schemaVersion: number;
  readonly outcome: SelectionOutcome;
  readonly reason: string;
  readonly fullFallback: boolean;
  readonly caseIds: string[];
  readonly caseHashes: ReadonlyArray<string | null>;
  readonly paths: PathImpact[];
  readonly unmatched: string[];
  readonly deletedDependencies: string[];
  readonly matrixSourcesChanged: string[];
}

export const SAFE_GITIGNORE_LINE_PATTERN: RegExp;
export function isSafeGitignorePatterns(patterns: readonly string[]): boolean;
export function classifyDynamicPathCategory(
  entry: ChangeEntry,
  index?: SelectionIndex | null,
): 'host-temp-or-generated' | 'pure-docs' | 'test-tools-or-config' | 'dynamic-visual-input' | 'production-render-or-motion' | 'unknown-production';
export function normalizePath(p: string | null | undefined): string;
export const SHARED_PRODUCTION_FILES: readonly string[];
export function isSharedProductionPath(p: string): boolean;
export const DYNAMIC_SPEC_PATTERN: RegExp;
export function isDynamicVisualSpec(p: string): boolean;
export function specKey(specPath: string): string;

export function resolveDynamicSelection(changedPaths: readonly ChangeEntry[], index: SelectionIndex): DynamicSelection;
export function shardCases(caseHashes: readonly string[], shardCount?: number): string[][];
export function shardCoverage(caseHashes: readonly string[], shards: readonly (readonly string[])[]): string[];

export interface ManifestScenario {
  readonly id: string;
  readonly domain: string;
  readonly dependencies: readonly string[];
  readonly caseCount: number;
}
export interface ManifestRunner {
  readonly file: string;
  readonly kind: RunnerKind;
  readonly runner: RunnerMode;
  readonly scenarios: readonly string[];
  readonly shardCount?: number;
  readonly wholeFile?: true;
}
export interface ManifestCase {
  readonly scenario: string;
  readonly caseId: string;
  readonly caseHash: string;
  readonly spec: string | null;
  readonly unit?: string;
  readonly domain: string;
  readonly dependencies: readonly string[];
  readonly timeline: { readonly kind: string; readonly sampleMode?: string; readonly phases?: number; readonly minFrames: number };
}
export interface CaseManifest {
  readonly schemaVersion: number;
  readonly generator: string;
  readonly protocolVersion: string;
  readonly policyVersion: string;
  readonly sources: readonly string[];
  readonly sourcesDigest: string;
  readonly scenarios: readonly ManifestScenario[];
  readonly runners: readonly ManifestRunner[];
  readonly cases: readonly ManifestCase[];
  readonly totals: { readonly cases: number };
}

export interface ManifestEntryInput {
  readonly scenario: { readonly id: string; readonly domain: string; readonly dependencies: readonly string[] };
  readonly case: { readonly id: string; readonly dependencies: readonly string[]; readonly timeline: { readonly kind: string; readonly sampleMode?: string; readonly phases?: number; readonly minFrames: number } };
  readonly caseKey?: string;
  readonly caseHash?: string;
}
export interface RunnerInput {
  readonly file: string;
  readonly kind: RunnerKind;
  readonly runner: RunnerMode;
  readonly scenarios: readonly string[];
  readonly shardCount?: number;
  readonly wholeFile?: boolean;
}
export interface BuildManifestOptions {
  readonly runners: readonly RunnerInput[];
  readonly entries: readonly ManifestEntryInput[];
  readonly sources: readonly string[];
  readonly protocolVersion?: string;
  readonly policyVersion?: string;
  /** (rel) → 文本；默认按进程工作目录读文件（生成器要传按仓库根读的那一份）。换行由 sourcesDigestOf 统一成 LF，这里原样读就行 */
  readonly read?: (rel: string) => string;
  readonly generator: string;
}
export function buildCaseManifest(options: BuildManifestOptions): { manifest: CaseManifest; problems: string[] };
export function serializeCaseManifest(manifest: CaseManifest): string;

export interface CaseIndex {
  readonly path: string;
  readonly manifest: CaseManifest | null;
  readonly digest: string | null;
  readonly sourcesDigest: string | null;
  readonly stale: boolean;
  readonly problems: string[];
}
export function readCaseIndex(root: string, options?: { read?: (rel: string) => string | null }): CaseIndex | null;
export function sourcesDigestOf(paths: readonly string[], read?: (rel: string) => string): string;

export interface RunnerPlan {
  readonly file: string;
  readonly kind: RunnerKind;
  readonly runner: RunnerMode;
  readonly scenarios: readonly string[];
  readonly wholeFile: boolean;
  readonly count: number;
  readonly cases: readonly string[];
  readonly shards: readonly (readonly string[])[];
  readonly shardCount?: number;
  readonly caseIds?: readonly string[];
  /** impact.mjs 算好带上（runnerDependencies 的内容指纹）；选择文件里每个条目都带它 */
  readonly inputFingerprint?: string;
}
export function planDynamicRunners(selection: DynamicSelection, manifest: CaseManifest): { runners: RunnerPlan[]; notApplicable: string[] };
export function runnerDependencies(runner: RunnerPlan, manifest: CaseManifest): string[];
export function dynamicSelectionKey(input: { indexDigest: string | null; protocolVersion?: string; policyVersion?: string; runners: readonly Pick<RunnerPlan, 'file' | 'kind' | 'wholeFile' | 'shardCount' | 'cases'>[] }): string;
export function buildDynamicVisualPlan(input: {
  indexDigest: string;
  runId: string;
  head: string;
  workspaceFingerprint: string;
  artifactsRoot: string;
  runners: readonly RunnerPlan[];
  protocolVersion?: string;
  policyVersion?: string;
}): DynamicVisualPlan;

export function visualInputFingerprint(dependencies: readonly string[], repoRoot: string): string;
export function sha256(value: string | Uint8Array): string;

/** runner.mjs 写进运行目录、经 E2E_DYNAMIC_VISUAL_PLAN 交给 e2e 的选择文件 */
export interface DynamicVisualPlan {
  readonly schemaVersion: number;
  readonly protocolVersion: string;
  readonly policyVersion: string;
  readonly indexDigest: string;
  readonly runId: string;
  readonly head: string;
  readonly workspaceFingerprint: string;
  readonly artifactsRoot: string;
  /** 只有按 case 选中、且选中数 > 0 的 e2e runner 才有条目；没有条目的 spec 跑它的全部 case */
  readonly runners: Readonly<Record<string, RunnerSelection>>;
}
export interface RunnerSelection {
  readonly runner: RunnerMode;
  readonly scenarios: readonly string[];
  readonly shardCount: number;
  readonly cases: readonly string[];
  readonly shards: readonly (readonly string[])[];
  readonly inputFingerprint: string;
}
