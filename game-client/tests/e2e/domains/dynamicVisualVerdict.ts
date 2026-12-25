/**
 * 采集规格的结论口径（60 号 §7：结论如实——D12 没人看过就是 BLOCKED，最终结论不是 PASS）。
 *
 * 一条 case 采完以后，规格只核对两件事：
 * 1. 自动检测器全部 PASS、自动层结论 PASS；
 * 2. D12（视觉审阅）在采集时还没签收：必须是 BLOCKED、原因写明 visual review pending，最终结论不是 PASS，也没有带审阅记录。
 *
 * 签收由 `npm run visual:review` 单独登记（reviews.json），由证据门禁核对，采集规格不替它下结论；
 * 规格也不因为「还没人看」让用例失败——门禁模式遇到第一条失败就停，同一分片后面的 case 连采集都没有，也就无从审阅
 * （pets / garments 规格一直按这个口径写；这里是给后来的采集规格共用的那一份）。
 *
 * 这个模块只读报告、不参与采集：用到它的场景（66 号料理台双手、65 号超市推车）把它列进自己的依赖清单，
 * 别的场景不列，输入指纹也就不受它影响。
 */
import type { RunCaseReport } from '../../dynamic-visual/core/runner.js';
import { VISUAL_REVIEW_ASSERTION_ID } from '../../dynamic-visual/core/types.js';

const PENDING = 'visual review pending';

/** 不符合口径的地方（空数组 = 符合）；每条都带 case id，方便分片日志里直接定位 */
export function autoVerdictProblems(report: RunCaseReport): string[] {
  const id = report.caseDef.id;
  const problems: string[] = [];
  const automatic = report.assertions.filter((a) => a.id !== VISUAL_REVIEW_ASSERTION_ID);
  if (automatic.length === 0) problems.push(`${id}: 没有自动检测器`);
  for (const a of automatic) {
    if (a.verdict !== 'PASS') problems.push(`${id}: ${a.id} ${a.verdict}${a.reason ? `（${a.reason}）` : ''}`);
  }
  if (report.autoVerdict !== 'PASS') problems.push(`${id}: 自动层结论 ${report.autoVerdict}`);
  const review = report.assertions.find((a) => a.id === VISUAL_REVIEW_ASSERTION_ID);
  if (review?.verdict !== 'BLOCKED') problems.push(`${id}: 没人看过时 D12 必须是 BLOCKED（实测 ${review?.verdict ?? '缺失'}）`);
  if (!(review?.reason ?? '').includes(PENDING)) problems.push(`${id}: D12 的原因应写明 ${PENDING}（实测 ${review?.reason ?? ''}）`);
  if (report.finalVerdict !== 'BLOCKED') problems.push(`${id}: 自动 PASS + 视觉审阅未签收不是最终 PASS（实测 ${report.finalVerdict}）`);
  if (!(report.blockedReason ?? '').includes(PENDING)) problems.push(`${id}: 最终结论的原因应写明 ${PENDING}（实测 ${report.blockedReason ?? '无'}）`);
  if (report.review !== undefined) problems.push(`${id}: 采集规格不应带审阅记录`);
  return problems;
}
