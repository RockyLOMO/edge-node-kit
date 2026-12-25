export const PERF_POLICY_VERSION: string;
export const MIN_PERF_ROUNDS: number;
export const REQUIRED_PERF_METRICS: readonly string[];
export const ABSOLUTE_BUDGET_60HZ: Readonly<{
  minAvgFps: number;
  minLow1Fps: number;
  maxRawP95Ms: number;
  maxRawP99Ms: number;
  maxScriptP95Ms: number;
  maxFlushP95Ms: number;
  maxSlow50Pct: number;
  maxSlow100Pct: number;
  maxSlow250Count: number;
  maxColdEnterMs: number;
  maxWarmEnterMs: number;
}>;
export const PERF_CASE_IDS: readonly string[];
export const SMOKE_CASES: readonly string[];

export interface PerfSelectionResult {
  triggered: boolean;
  cases: string[];
  reasons: string[];
}

export interface PerfEnv {
  machine?: string;
  browserVersion?: string;
  viewport?: string;
}

export interface PerfSample {
  head?: string;
  env?: PerfEnv;
  inputHash?: string;
  samplesValid?: boolean;
  truncated?: boolean;
  diagnosticOnly?: boolean;
  avgFps?: number;
  avgFpsRounds?: number[];
  low1Fps?: number;
  rawP95Ms?: number;
  rawP99Ms?: number;
  scriptP95Ms?: number;
  flushP95Ms?: number;
  mountMs?: number;
  slow50Pct?: number;
  slow100Pct?: number;
  slow250Count?: number;
  coldEnterMs?: number;
  warmEnterMs?: number;
  cases?: Record<string, boolean>;
}

export interface PerfAbsoluteResult {
  status: 'passed' | 'failed' | 'blocked';
  problems: string[];
  checks: Array<{ metric: string; actual: number; limit: number; ok: boolean; rule: string }>;
}

export interface PerfCompareResult {
  status: 'passed' | 'failed' | 'blocked' | 'inconclusive';
  problems: string[];
  checks: Array<{ metric: string; baseline: number; candidate: number; ok: boolean; rule: string }>;
  absoluteChecks?: PerfAbsoluteResult['checks'];
}

export function selectPerfCasesForPaths(paths: readonly string[]): PerfSelectionResult;
export function evaluateAbsoluteBudget(
  sample?: PerfSample,
  budget?: typeof ABSOLUTE_BUDGET_60HZ,
): PerfAbsoluteResult;
export function comparePerfPair(args: {
  baseline?: PerfSample;
  candidate?: PerfSample;
  expectedHead?: string | null;
  requiredCases?: readonly string[];
  enforceAbsoluteBudget?: boolean;
  budget?: typeof ABSOLUTE_BUDGET_60HZ;
}): PerfCompareResult;
