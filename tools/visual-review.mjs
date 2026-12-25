#!/usr/bin/env node
// npm run visual:review —— 60 号 §7 / §8.3 的本地视觉审阅登记命令（远端 SSH 拉回已下线）。
// 这里只做参数解析和打印；全部逻辑在 game-client/tests/dynamic-visual/report/review-store.mjs（TypeScript 侧共用同一份）。
// 退出码：0 = 完成；1 = --verify 发现问题；2 = 拒绝 / 用法错误（签收没写入）。
import { pathToFileURL } from 'node:url';
import { ReviewRefusal, parseReviewArgs, recordReview, reviewUsage, verifyReviews } from '../game-client/tests/dynamic-visual/report/review-store.mjs';

export async function main(argv, io = { out: console.log, err: console.error }) {
  let args;
  try {
    args = parseReviewArgs(argv);
  } catch (err) {
    io.err(`visual:review: ${err instanceof ReviewRefusal ? err.message : String(err)}`);
    io.err(reviewUsage());
    return 2;
  }
  if (args.mode === 'help') {
    io.out(reviewUsage());
    return 0;
  }
  try {
    if (args.mode === 'verify') {
      const result = verifyReviews(args.report);
      io.out(`review status: ${result.status} — ${result.cases.length} case(s): ${result.signed} signed, ${result.pending} pending, ${result.notReviewable} not reviewable`);
      for (const c of result.cases) {
        const signed = c.signed ? `signed ${c.signed} by ${c.reviewer}` : c.pending ? 'not signed' : '';
        io.out(`  ${c.caseHash.slice(0, 12)}  auto ${c.autoVerdict} → final ${c.finalVerdict}  ${c.classification}${signed ? `  ${signed}` : ''}`);
      }
      for (const p of result.problems) io.err(`problem: ${p.message}`);
      if (result.written.length > 0) io.out(`written: ${result.written.join(', ')}`);
      return result.ok ? 0 : 1;
    }
    const result = recordReview(args.report, args);
    io.out(
      `recorded: case ${result.caseHash} ${result.record.verdict} by ${result.record.reviewer} (${result.record.reviewerKind}) → ${result.d12.id} ${result.d12.verdict}, finalVerdict ${result.finalVerdict}` +
        (result.replaced ? ` (replaced ${result.replaced.verdict} by ${result.replaced.reviewer})` : ''),
    );
    io.out(`review status: ${result.status}`);
    io.out(`written: ${result.written.join(', ')}`);
    return 0;
  } catch (err) {
    if (err instanceof ReviewRefusal) {
      io.err(`visual:review refused: ${err.message}`);
      return 2;
    }
    io.err(`visual:review failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    return 2;
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
