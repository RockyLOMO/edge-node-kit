/**
 * 60 号 §7 / §8.3 视觉审阅的 TypeScript 侧入口：runner / 证据代码用它把一条审阅记录套到 case 上，
 * 得到和 `npm run visual:review` 命令完全一致的 D12 结果、finalVerdict 和 reviewStatus。
 * 这里不写逻辑——全部在 report/review-store.mjs（纯 Node，命令和 TS 共用一份），本文件只补类型和两个便利函数。
 */
import type { CaseRunReport, ReviewRecord } from '../core/types.js';
import {
  REVIEW_KINDS,
  REVIEW_STATUSES,
  REVIEW_STORE_FILE,
  REVIEW_USAGE,
  REVIEW_VERDICTS,
  ReviewRefusal,
  VISUAL_REVIEW_ID,
  applyReview as applyReviewStore,
  buildReviewRecord,
  caseDirName,
  classifyCase as classifyCaseStore,
  combineVerdicts as combineVerdictsStore,
  computeReviewStatus as computeReviewStatusStore,
  deepEqual,
  formatReviewCommand,
  inspectArtifact,
  isSafeRelativePath,
  loadReviewRun,
  parseReviewArgs as parseReviewArgsStore,
  readReviewStore,
  recordReview as recordReviewStore,
  requiredSpeeds,
  reviewCoverage,
  reviewD12Result as reviewD12ResultStore,
  reviewUsage,
  sha256Hex,
  validateReview as validateReviewStore,
  verifyCaseArtifacts,
  verifyReviews as verifyReviewsStore,
  type ArtifactInspection,
  type ParsedReviewArgs,
  type RecordReviewResult,
  type ReplacedReview,
  type ReviewBinding,
  type ReviewClassification,
  type ReviewCoverage,
  type ReviewKind,
  type ReviewProblem,
  type ReviewRequest,
  type ReviewRun,
  type ReviewStatus,
  type ReviewStore,
  type ReviewValidation,
  type ReviewVerdict,
  type SignArgs,
  type SignedReview,
  type VerifyArgs,
  type VerifyCaseState,
  type VerifyReviewsResult,
} from './review-store.mjs';

export {
  REVIEW_KINDS,
  REVIEW_STATUSES,
  REVIEW_STORE_FILE,
  REVIEW_USAGE,
  REVIEW_VERDICTS,
  ReviewRefusal,
  VISUAL_REVIEW_ID,
  buildReviewRecord,
  caseDirName,
  deepEqual,
  formatReviewCommand,
  inspectArtifact,
  isSafeRelativePath,
  loadReviewRun,
  readReviewStore,
  requiredSpeeds,
  reviewCoverage,
  reviewUsage,
  sha256Hex,
  verifyCaseArtifacts,
};
export type {
  ArtifactInspection,
  ParsedReviewArgs,
  RecordReviewResult,
  ReplacedReview,
  ReviewBinding,
  ReviewClassification,
  ReviewCoverage,
  ReviewKind,
  ReviewProblem,
  ReviewRequest,
  ReviewRun,
  ReviewStatus,
  ReviewStore,
  ReviewValidation,
  ReviewVerdict,
  SignArgs,
  SignedReview,
  VerifyArgs,
  VerifyCaseState,
  VerifyReviewsResult,
};

/** 这条审阅记录对 case 成不成立（覆盖、倍率、绑定、自动结论）；拒绝原因在 problems 里，文案和命令一致 */
export function validateReview(caseReport: CaseRunReport, review: ReviewRecord, options: { inputFingerprint?: string } = {}): ReviewValidation {
  return validateReviewStore(caseReport, review, options);
}

/** 这条记录推出的 D12 结果（PASS / FAIL / BLOCKED 及原因） */
export function reviewD12Result(caseReport: CaseRunReport, review: ReviewRecord) {
  return reviewD12ResultStore(caseReport, review);
}

/** 套上审阅记录，返回新的 case 报告：review、D12、finalVerdict / blockedReason 重算，autoVerdict 与其它断言原样 */
export function applyReview<T extends CaseRunReport>(caseReport: T, review: ReviewRecord): T {
  return applyReviewStore(caseReport, review);
}

export function combineVerdicts(results: ReadonlyArray<{ verdict: CaseRunReport['assertions'][number]['verdict'] }>): CaseRunReport['finalVerdict'] {
  return combineVerdictsStore(results);
}

export function classifyCase(caseReport: Pick<CaseRunReport, 'frames' | 'assertions' | 'finalVerdict' | 'review'>): ReviewClassification {
  return classifyCaseStore(caseReport);
}

export function computeReviewStatus(cases: ReadonlyArray<Pick<CaseRunReport, 'finalVerdict' | 'review'>>): ReviewStatus {
  return computeReviewStatusStore(cases);
}

/** 命令行参数 → 请求（给自测和报告里「建议命令」的校验用）；参数不对抛 ReviewRefusal */
export function parseReviewArgs(argv: readonly string[]): ParsedReviewArgs | VerifyArgs | SignArgs {
  return parseReviewArgsStore(argv);
}

/** 登记签收（同 npm run visual:review 的签收路径）；拒绝抛 ReviewRefusal，成功返回写好的文件 */
export function recordReview(rootDir: string, request: SignArgs, options: { now?: string | (() => string) } = {}): RecordReviewResult {
  return recordReviewStore(rootDir, request, options);
}

/** 重新核对整趟并重算 reviewStatus（同 npm run visual:review -- --verify） */
export function verifyReviews(rootDir: string): VerifyReviewsResult {
  return verifyReviewsStore(rootDir);
}

export type ReviewState = 'signed-pass' | 'signed-fail' | 'signed-blocked' | 'pending' | 'not-reviewable';

/** 报告里一个 case 的审阅状态：签了什么，或者为什么签不了 PASS（自动结论不是 PASS / 没有帧） */
export function reviewStateOf(caseReport: Pick<CaseRunReport, 'autoVerdict' | 'frames' | 'review'>): ReviewState {
  if (caseReport.review) return caseReport.review.verdict === 'PASS' ? 'signed-pass' : caseReport.review.verdict === 'FAIL' ? 'signed-fail' : 'signed-blocked';
  if (caseReport.autoVerdict !== 'PASS' || caseReport.frames.length === 0) return 'not-reviewable';
  return 'pending';
}

/** 待审阅 case 的建议命令：看全部帧、时间轴声明的每一档倍率；审阅者名字由看的人填 */
export function suggestReviewCommand(rootDir: string, caseReport: Pick<CaseRunReport, 'caseHash' | 'caseDef'>): string {
  const speeds = requiredSpeeds(caseReport);
  return formatReviewCommand({
    report: rootDir,
    caseHash: caseReport.caseHash,
    verdict: 'PASS',
    reviewer: '<name>',
    kind: 'human',
    frames: 'all',
    ...(speeds.length > 0 ? { speeds } : {}),
  });
}
