/**
 * review-store.mjs 的类型声明（TypeScript 侧 report/review.ts 和报告代码经它使用同一份逻辑）。
 */
import type { AssertionResult, CaseRunReport, ReviewRecord } from '../core/types.js';

export type ReviewStatus = 'reviewPending' | 'partial' | 'complete' | 'failed';
export type ReviewKind = 'human' | 'vision-agent';
export type ReviewVerdict = 'PASS' | 'FAIL' | 'BLOCKED';
export type Verdict = 'PASS' | 'FAIL' | 'BLOCKED' | 'NA';
export type ReviewClassification = 'pass' | 'product-fail' | 'tool-blocked' | 'review-pending' | 'na' | 'not-run';

export const REVIEW_STORE_VERSION: number;
export const REVIEW_STORE_FILE: string;
export const VISUAL_REVIEW_ID: string;
export const REVIEW_KINDS: readonly ReviewKind[];
export const REVIEW_VERDICTS: readonly ReviewVerdict[];
export const REVIEW_STATUSES: readonly ReviewStatus[];
export const REVIEW_USAGE: string;

export class ReviewRefusal extends Error {
  /** 稳定的类别码（tests 用它断言），message 是给人看的完整文案 */
  readonly code: string;
  constructor(code: string, message: string);
}

export interface ParsedReviewArgs {
  mode: 'help';
}

export interface VerifyArgs {
  mode: 'verify';
  report: string;
}

export interface SignArgs {
  mode: 'sign';
  report: string;
  caseHash: string;
  verdict: ReviewVerdict;
  reviewer: string;
  kind: ReviewKind;
  /** undefined = 没给；PASS 必须给 */
  frames: 'all' | number[] | undefined;
  speeds: number[] | undefined;
  defectFrames: number[];
  notes: string | undefined;
  replace: string | undefined;
}

export type ReviewRequest = SignArgs;

export function parseReviewArgs(argv: readonly string[]): ParsedReviewArgs | VerifyArgs | SignArgs;
export function reviewUsage(): string;
export function formatReviewCommand(request: {
  report: string;
  caseHash: string;
  verdict: ReviewVerdict;
  reviewer: string;
  kind: ReviewKind;
  frames?: 'all' | readonly number[];
  speeds?: readonly number[];
  defectFrames?: readonly number[];
  notes?: string;
  replace?: string;
}): string;
export function sha256Hex(input: string | Uint8Array): string;

export interface ReviewRun {
  readonly rootDir: string;
  readonly paths: { root: string; manifest: string; summary: string; metrics: string; store: string };
  readonly manifest: ReviewManifestShape;
  readonly summary: RunSummaryShape;
  readonly metrics: RunMetricsShape;
}

/** 只声明审阅用得到的字段（完整白名单校验在 manifest.ts） */
export interface ReviewManifestShape {
  protocolVersion: string;
  policyVersion: string;
  runId: string;
  head?: string;
  workspaceFingerprint?: string;
  inputFingerprint?: string;
  reviewStatus?: ReviewStatus;
  cases: CaseRunReport[];
}

export interface RunSummaryShape {
  reviewStatus: ReviewStatus;
  totals: Record<string, unknown>;
  cases: Array<{ caseKey: string; caseHash: string; dir: string; finalVerdict: Verdict; autoVerdict: Verdict; classification: ReviewClassification; frameCount: number }>;
}

export interface RunMetricsShape {
  cases: Array<Record<string, unknown>>;
}

export function loadReviewRun(rootDir: string): ReviewRun;
export function caseDirName(caseReport: Pick<CaseRunReport, 'caseHash' | 'artifacts'>, summary: { cases?: ReadonlyArray<{ caseHash?: string; dir?: string }> } | null): string;
export function isSafeRelativePath(rel: unknown): boolean;

export interface ArtifactInspection {
  id: string;
  kind: string;
  relPath: string;
  ok: boolean;
  state: 'ok' | 'missing' | 'size' | 'sha256' | 'unsafe-path';
  expectedSha256: string;
  expectedSize: number;
  actualSha256: string | null;
  actualSize: number | null;
  absPath?: string;
  message: string;
}

export function inspectArtifact(rootDir: string, caseDir: string, caseHash: string, artifact: CaseRunReport['artifacts'][number]): ArtifactInspection;
export function verifyCaseArtifacts(rootDir: string, caseDir: string, caseReport: Pick<CaseRunReport, 'caseHash' | 'artifacts'>): { ok: boolean; problems: string[]; inspected: ArtifactInspection[] };

export interface ReviewCoverage {
  continuous: boolean;
  frames: number[];
  keyFrames: number[];
}
export function reviewCoverage(caseReport: Pick<CaseRunReport, 'frames' | 'sampleMode'>): ReviewCoverage;
export function requiredSpeeds(caseReport: Pick<CaseRunReport, 'caseDef'>): number[];

export interface ReviewProblem {
  code: string;
  message: string;
}
export interface ReviewValidation {
  ok: boolean;
  problems: readonly ReviewProblem[];
  d12?: AssertionResult;
}
export function validateReview(
  caseReport: Pick<CaseRunReport, 'caseHash' | 'assertions' | 'frames' | 'artifacts' | 'autoVerdict' | 'blockedReason' | 'sampleMode' | 'caseDef'>,
  review: ReviewRecord,
  options?: { inputFingerprint?: string },
): ReviewValidation;
export function reviewD12Result(caseReport: Pick<CaseRunReport, 'caseHash' | 'assertions' | 'frames' | 'artifacts' | 'autoVerdict' | 'blockedReason' | 'sampleMode' | 'caseDef'>, review: ReviewRecord): AssertionResult;
export function combineVerdicts(results: ReadonlyArray<{ verdict: Verdict }>): Verdict;
export function classifyCase(caseReport: Pick<CaseRunReport, 'frames' | 'assertions' | 'finalVerdict' | 'review'>): ReviewClassification;
export function computeReviewStatus(cases: ReadonlyArray<Pick<CaseRunReport, 'finalVerdict' | 'review'>>): ReviewStatus;
export function applyReview<T extends CaseRunReport>(caseReport: T, review: ReviewRecord): T;

export interface ReviewBinding {
  head: string | null;
  workspaceFingerprint: string | null;
  inputFingerprint: string | null;
  protocolVersion: string;
  policyVersion: string;
}
export interface ReplacedReview {
  record: ReviewRecord;
  binding: ReviewBinding;
  recordedAt: string;
  replacedReason: string;
  replacedAt: string;
}
export interface SignedReview {
  record: ReviewRecord;
  binding: ReviewBinding;
  recordedAt: string;
  history: ReplacedReview[];
}
export interface ReviewStore {
  schemaVersion: number;
  runId: string | null;
  records: Record<string, SignedReview>;
}
export function readReviewStore(rootDir: string): ReviewStore;
export function deepEqual(a: unknown, b: unknown): boolean;
export function buildReviewRecord(
  caseReport: Pick<CaseRunReport, 'caseHash' | 'frames' | 'artifacts'>,
  request: SignArgs,
  manifest: Pick<ReviewManifestShape, 'inputFingerprint'>,
  reviewedAt: string,
): ReviewRecord;

export interface RecordReviewResult {
  status: ReviewStatus;
  caseHash: string;
  record: ReviewRecord;
  finalVerdict: Verdict;
  d12: AssertionResult;
  replaced: { reviewer: string; verdict: ReviewVerdict; reviewedAt: string } | null;
  written: string[];
}
export function recordReview(rootDir: string, request: SignArgs, options?: { now?: string | (() => string) }): RecordReviewResult;

export interface VerifyCaseState {
  caseHash: string;
  caseId: string | undefined;
  finalVerdict: Verdict;
  autoVerdict: Verdict;
  classification: ReviewClassification;
  signed: ReviewVerdict | null;
  reviewer: string | null;
  pending: boolean;
  reviewable: boolean;
}
export interface VerifyReviewsResult {
  status: ReviewStatus;
  ok: boolean;
  problems: ReadonlyArray<ReviewProblem & { caseHash?: string }>;
  cases: VerifyCaseState[];
  inspected: ArtifactInspection[];
  written: string[];
  signed: number;
  pending: number;
  notReviewable: number;
}
export function verifyReviews(rootDir: string): VerifyReviewsResult;
