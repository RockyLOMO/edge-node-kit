/**
 * 55 号服饰矩阵的浏览器规格（60 号 §6）：12 套 §10.2 搭配 × 2 身形 × 走 / 跑 / 蹦 × 四向 = 288 个 case，
 * 在动作实验室测试宿主上经真实采集桥逐帧采集。
 *
 * 每条用例跑「一套搭配 × 一个步态」的四个朝向（4 个 case × 33 帧），证据落在 Playwright 的 test-results/<用例>/dynamic-visual 下：
 * 真实截图、局部放大、manifest / metrics / summary、报告 index.html（和基线规格同一套 VisualRun）。
 *
 * 断言分三类，不混在一起：
 * 1. 证据本身是真的：每帧文件在、大小与 sha256 和 manifest 一致、每帧都有局部放大、报告只用相对路径；
 * 2. 通道本身是对的：D07 / D08 必须 PASS（浏览器读到的几何和 Node 通道一样连续、接缝对得上）；
 *    D13 必须真的量到了（不是 BLOCKED）；**没有长袖的搭配 D13 必须 PASS**——短袖骑肩→肘，袖口本来就该跟得住，
 *    这一条是通道没坏的硬证据；
 * 3. 结论如实：D12 没人看过就是 BLOCKED，最终结论不是 PASS。
 *
 * 有长袖的搭配（卫衣、牛仔外套）当前会量出 D13 FAIL——那是已记录的生产缺陷（袖口不跟随后臂，修复归 55 号），
 * 这里**不把它写成期望失败**：只把实测值随用例附上，报告里看得见。修复后这条规格不需要改。
 *
 * 按 case 选择与分片（60 号 §8.2）：verify 经 E2E_DYNAMIC_VISUAL_PLAN 带来本 spec 选中的 caseHash 与分片；
 * spec 只跑选中分片的 case，并在加载时用 assertShardsCoverSelection 核对分片并集 = 计划。
 * 没有计划（单条 spec 诊断运行）才跑全部 288 个 case（按搭配 × 身形分组）；可选 E2E_DYNAMIC_VISUAL_SHARD 只跑其中一片。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import type { Page, TestInfo } from '@playwright/test';
import { expect, test } from '../helpers';
import {
  VISUAL_REVIEW_ASSERTION_ID,
  VisualRun,
  assertShardsCoverSelection,
  checkFrameArtifacts,
  dynamicVisualSelectionFor,
  openLab,
  repoRootOf,
  selectShard,
  visualInputFingerprint,
  type CaseDef,
  type LabBridge,
  type RunCaseReport,
  type VisualRunResult,
} from '../domains/dynamicVisual';
import { LabGarmentPageAdapter } from '../domains/labGarmentAdapter';
import {
  GARMENT_LAB_DEPENDENCIES,
  GARMENT_LAB_MATRIX_COUNTS,
  GARMENT_LAB_SCENARIO_ID,
  buildGarmentLabCases,
} from '../../dynamic-visual/scenarios/doc55GarmentsLab.js';
import { GARMENT_BODY_TYPES, GARMENT_OUTFITS } from '../../dynamic-visual/scenarios/doc55Garments.js';

// 实验室宿主不登录、不装声音包快速缓存：它不碰账号、不碰存档，只挂真实的 mountMotionLab
test.use({ testAccount: false, fastVoicePack: false });

const SPEC_PATH = 'game-client/tests/e2e/home/home.dynamic-visual-garments.spec.ts';
/** 一个测试最多跑一个分片（最多 36 个 case × 33 帧）；按 TEST_TOTAL 走机器倍率 */
test.setTimeout(scaledTimeout('TEST_TOTAL', 1_800_000));

const D13 = 'D13_GarmentAttachmentCheck';
const ALL_CASES: readonly CaseDef[] = buildGarmentLabCases();
if (ALL_CASES.length !== GARMENT_LAB_MATRIX_COUNTS.cases) {
  throw new Error(`doc55.garments.lab 应有 ${GARMENT_LAB_MATRIX_COUNTS.cases} 个 case，实际 ${ALL_CASES.length}`);
}

interface CaseGroup {
  readonly label: string;
  readonly cases: readonly CaseDef[];
}

/** 按 case 选择 / 分片（60 号 §8.2）：有计划只跑选中分片；没有计划按搭配 × 身形分组（每组 3 步态 × 4 向 = 12 个 case） */
function buildGroups(): CaseGroup[] {
  const selection = dynamicVisualSelectionFor(SPEC_PATH);
  if (selection) {
    assertShardsCoverSelection(ALL_CASES, selection, selection.shards.map((_, index) => index));
    const shardCount = selection.shards.length;
    const requested = process.env.E2E_DYNAMIC_VISUAL_SHARD;
    let indexes = Array.from({ length: shardCount }, (_, index) => index).filter((index) => selection.shards[index]!.length > 0);
    if (requested !== undefined && requested !== '') {
      const index = Number(requested);
      if (!Number.isInteger(index) || index < 0 || index >= shardCount) {
        throw new Error(`E2E_DYNAMIC_VISUAL_SHARD=${requested} is not a valid shard index 0..${shardCount - 1}`);
      }
      if (selection.shards[index]!.length === 0) throw new Error(`E2E_DYNAMIC_VISUAL_SHARD=${requested} is an empty shard of the plan`);
      indexes = [index];
    }
    return indexes.map((index) => ({
      label: `分片 ${index + 1}/${shardCount}`,
      cases: selectShard(ALL_CASES, selection, index),
    }));
  }
  const groups: CaseGroup[] = [];
  for (const entry of GARMENT_OUTFITS) {
    for (const bodyType of GARMENT_BODY_TYPES) {
      const cases = ALL_CASES.filter((c) => c.id.startsWith(`lab.garment.${entry.id}.${bodyType}.`));
      if (cases.length > 0) groups.push({ label: `${entry.id}.${bodyType}`, cases });
    }
  }
  return groups;
}

/** 每一帧：artifactId 指向本案的帧产物、文件在、大小和 sha256 一致、产物上的帧号 / 时刻 / 渲染提交号和采样一致；每帧都有局部放大 */
function expectEveryFrameIsReal(outRoot: string, report: RunCaseReport): void {
  expect(report.frames.length, `${report.caseDef.id}: 采样帧数`).toBeGreaterThanOrEqual(report.caseDef.timeline.minFrames ?? 1);
  const checks = checkFrameArtifacts(outRoot, report);
  const samples = new Map(report.frames.map((f) => [f.frame, f] as const));
  for (const c of checks) {
    const sample = samples.get(c.entry.frame!)!;
    expect(c.entry.kind, `frame ${sample.frame} 的产物种类`).toBe('frame');
    expect(c.entry.tMs, `frame ${sample.frame} 产物上的时刻`).toBe(sample.tMs);
    expect(c.entry.dpr, `frame ${sample.frame} 的设备像素比`).toBe(2);
    expect(sample.renderSeq, `frame ${sample.frame} 必须带渲染提交号`).toBe(c.entry.renderSeq);
    expect(c.sizeOk, `frame ${sample.frame}: ${c.path} 的大小应等于 manifest 里的 ${c.entry.sizeBytes}`).toBe(true);
    expect(c.shaOk, `frame ${sample.frame}: ${c.path} 的 sha256 应等于 manifest 里的 ${c.entry.sha256}`).toBe(true);
    expect(c.bytes.byteLength, `frame ${sample.frame} 不能是空文件`).toBeGreaterThan(1000);
  }
  // 固定相位：每个相位各是一次渲染提交
  const seqs = report.frames.map((f) => f.renderSeq);
  expect(new Set(seqs).size, `${report.caseDef.id}: 每个相位的 renderSeq 应互不相同`).toBe(seqs.length);
  const details = report.artifacts.filter((a) => a.kind === 'frame-detail');
  expect(details.length, '局部放大的件数').toBe(report.frames.length);
  for (const d of details) {
    expect(readFileSync(join(outRoot, report.caseHash, d.path)).byteLength, `局部放大 ${d.path} 的大小`).toBe(d.sizeBytes);
    expect(d.scale, '局部放大倍率').toBe(3);
  }
}

/** 通道对不对 + 结论实不实（见文件头的三类断言） */
function expectVerdicts(report: RunCaseReport): { d13: { verdict: string; actual: number | undefined; reason: string } } {
  const automatic = report.assertions.filter((a) => a.id !== VISUAL_REVIEW_ASSERTION_ID);
  expect(automatic.length, `${report.caseDef.id}: 自动检测器的数量`).toBeGreaterThan(0);
  for (const a of automatic) {
    expect(a.id, `${report.caseDef.id}: 不应出现 runner 的事件覆盖检查`).not.toBe('Runner_EventCoverage');
    expect(Number.isFinite(a.actual), `${report.caseDef.id}: ${a.id} 应给出实测值（${a.reason ?? ''}）`).toBe(true);
    if (a.id === 'D07_MotionContinuityCheck' || a.id === 'D08_CycleSeamCheck') {
      expect(a.verdict, `${report.caseDef.id}: ${a.id} ${a.reason ?? ''}`).toBe('PASS');
    }
  }
  const d13 = report.assertions.find((a) => a.id === D13);
  expect(d13, `${report.caseDef.id}: 必须真的跑了 D13`).toBeDefined();
  // D13 量到了就是 PASS / FAIL；BLOCKED 说明绑定表或锚点没接上，属于通道坏了
  expect(['PASS', 'FAIL'], `${report.caseDef.id}: D13 必须是实测结论（${d13?.reason ?? ''}）`).toContain(d13!.verdict);
  // 没有长袖的搭配：袖口骑肩→肘，必须跟得住
  const longSleeves = Number(report.caseDef.parameters.longSleeves ?? 0);
  if (longSleeves === 0) {
    expect(d13!.verdict, `${report.caseDef.id}: 这套搭配没有长袖，D13 必须 PASS（${d13!.reason ?? ''}）`).toBe('PASS');
  }
  const review = report.assertions.find((a) => a.id === VISUAL_REVIEW_ASSERTION_ID);
  expect(review?.verdict, '没人看过：D12 必须是 BLOCKED').toBe('BLOCKED');
  expect(review?.reason ?? '', 'D12 的原因').toContain('visual review pending');
  expect(report.finalVerdict, '自动层不是最终 PASS').not.toBe('PASS');
  expect(report.review, '不应伪造审阅记录').toBeUndefined();
  return { d13: { verdict: d13!.verdict, actual: d13!.actual, reason: d13!.reason ?? '' } };
}

/** 报告里每一帧都按相对路径引用，不引用任何 http(s):// 或根路径资源；派生产物已登记、联系表 / 原图都能读 */
function expectReportHtml(result: VisualRunResult, reports: readonly RunCaseReport[]): void {
  const html = readFileSync(result.htmlPath, 'utf8');
  for (const report of reports) {
    for (const a of report.artifacts.filter((x) => x.kind === 'frame')) {
      expect(html.includes(`${report.caseHash}/${a.path}`), `报告应按相对路径引用 ${report.caseHash}/${a.path}`).toBe(true);
    }
    expect(html.includes(report.caseDef.id), `报告应列出 case ${report.caseDef.id}`).toBe(true);
  }
  const refs = [...html.matchAll(/\b(?:src|href|poster)\s*=\s*"([^"]*)"/g)].map((m) => m[1]!);
  expect(refs.length, '报告应有资源引用').toBeGreaterThan(0);
  const absolute = refs.filter((r) => /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(r) || r.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(r));
  expect(absolute, '报告的资源引用必须都是相对路径').toEqual([]);
  expect(result.problems, '报告视图不应发现原始产物和 manifest 对不上').toEqual([]);
  expect(result.registered, '派生产物应已登记进 manifest').toBe(true);
  for (const report of reports) {
    const view = result.views.find((v) => v.report.caseHash === report.caseHash)!;
    expect(view.sheets.length, `${report.caseDef.id}: 联系表页数`).toBeGreaterThan(0);
    expect(existsSync(join(result.outRoot, view.sheets[0]!.file)), '联系表文件应存在').toBe(true);
    for (const frame of view.frames) expect(frame.image, `${report.caseDef.id}: 第 ${frame.frame} 帧的原图应可读`).not.toBeNull();
  }
  for (const name of ['manifest.json', 'metrics.json', 'summary.json', 'index.html']) expect(existsSync(join(result.outRoot, name)), `${name} 应存在`).toBe(true);
}

async function runGarmentGroup(page: Page, testInfo: TestInfo, label: string, cases: readonly CaseDef[]): Promise<void> {
  const bridge: LabBridge = await openLab(page);
  const run = await VisualRun.open(page, { testInfo, inputFingerprint: await visualInputFingerprint(GARMENT_LAB_DEPENDENCIES, repoRootOf()) });
  const adapter = new LabGarmentPageAdapter({ bridge });
  const started = Date.now();
  const reports: RunCaseReport[] = [];
  const d13Rows: Array<Record<string, unknown>> = [];
  for (const testCase of cases) {
    const report = await run.runCase(testCase, adapter);
    expect(report.frames.length, `${testCase.id}: 采样帧数（阻塞原因：${report.blockedReason ?? '无'}）`).toBeGreaterThan(0);
    reports.push(report);
  }
  const result = await run.finish({ testInfo });
  for (const report of reports) {
    expectEveryFrameIsReal(result.outRoot, report);
    const { d13 } = expectVerdicts(report);
    d13Rows.push({
      caseId: report.caseDef.id,
      longSleeves: report.caseDef.parameters.longSleeves,
      shortSleeves: report.caseDef.parameters.shortSleeves,
      d13: d13.verdict,
      actual: d13.actual,
      reason: d13.reason,
      frames: report.frames.length,
      caseHash: report.caseHash,
    });
  }
  expectReportHtml(result, reports);
  await testInfo.attach(`${label} D13`, {
    body: Buffer.from(JSON.stringify({ scenario: GARMENT_LAB_SCENARIO_ID, matrix: GARMENT_LAB_MATRIX_COUNTS, rows: d13Rows }, null, 2)),
    contentType: 'application/json',
  });
  const bytes = reports.reduce((sum, r) => sum + r.artifacts.reduce((s, a) => s + a.sizeBytes, 0), 0);
  const lines = d13Rows.map((r) => `${String(r.caseId)}: D13 ${String(r.d13)} (${String(r.actual)}) · ${String(r.frames)} frames`);
  console.log(`[garment-browser] ${label}:\n[garment-browser]   ${lines.join('\n[garment-browser]   ')}\n[garment-browser]   total ${Date.now() - started} ms, ${(bytes / 1024 / 1024).toFixed(1)} MiB, report ${result.htmlPath}`);
}

const GROUPS = buildGroups();

test.describe('55 号服饰矩阵（浏览器通道）：真实渲染逐帧采集 + D07 / D08 / D13', () => {
  for (const group of GROUPS) {
    test(`${group.label}：${group.cases.map((c) => c.id).join(', ')} @motion-lab`, async ({ page }, testInfo) => {
      await runGarmentGroup(page, testInfo, group.label, group.cases);
    });
  }
});
