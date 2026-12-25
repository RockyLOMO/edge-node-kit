/**
 * 55 号 H-11 持物附着（D02）与服饰 / 背包分层遮挡（D09）的浏览器规格（60 号 §5 真实生产消费者）：
 * 7 套配置 × 四向 = 28 个 case，每个 32 相位 + 接缝 = 33 帧，在动作实验室测试宿主上经真实采集桥逐帧采集。
 *
 * 复用同一套框架（不另建持物 / 遮挡测试架构）：
 * - case 定义是 scenarios/doc55AccessoriesLab.ts（doc55.accessories.lab）的 28 个 case；
 * - 浏览器 adapter（LabAccessoryPageAdapter）只把真实渲染的手持物 / 手提包握点与分层像素证据换算成协议锚点 / 遮挡证据；
 * - D02 量「掌心锚点 hand:<侧>:palm ↔ 持物握点 item:<侧>」的逐帧距离（移动上限默认 1.5 svg）；
 * - D09 量「外衣 garment:outerwear 压住短袖内搭 garment:top」的 DOM 顺序 + 重叠区真实像素 alpha 覆盖率（requirePixel: true）；
 * - D12 视觉审阅没人看过就是 BLOCKED，最终结论不是 PASS（不伪造签名）。
 *
 * 按 case 选择与分片（60 号 §8.2）：verify 经 E2E_DYNAMIC_VISUAL_PLAN 带来本 spec 选中的 caseHash 和分片；
 * 加载时用 assertShardsCoverSelection 核对分片并集 = 计划。没有计划（单条 spec 诊断运行）才跑全部 8 个 case（按配置分组）。
 * 可选 E2E_DYNAMIC_VISUAL_SHARD=<分片下标> 只跑其中一片。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page, TestInfo } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { expect, test } from '../helpers';
import {
  VISUAL_REVIEW_ASSERTION_ID,
  VisualRun,
  assertionOf,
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
import { LabAccessoryPageAdapter } from '../domains/labAccessoryAdapter';
import {
  ACCESSORY_LAB_CONFIGS,
  ACCESSORY_LAB_DEPENDENCIES,
  ACCESSORY_LAB_MATRIX_COUNTS,
  ACCESSORY_LAB_SCENARIO_ID,
  buildAccessoryLabCases,
  type AccessoryLabItem,
} from '../../dynamic-visual/scenarios/doc55AccessoriesLab.js';
import { GARMENT_FRAMES_PER_CASE } from '../../dynamic-visual/scenarios/doc55Garments.js';

// 实验室宿主不登录、不装声音包快速缓存：它不碰账号、不存档，只挂真实的 mountMotionLab
test.use({ testAccount: false, fastVoicePack: false });

const SPEC_PATH = 'game-client/tests/e2e/home/home.dynamic-visual-accessories.spec.ts';
const D02 = 'D02_AttachmentCheck';
const D09 = 'D09_OcclusionCheck';
const D12 = VISUAL_REVIEW_ASSERTION_ID;
/** 一个测试最多跑一个分片（最多 7 个 case × 33 帧）；D09 每帧真实栅格化，给足时间，按 TEST_TOTAL 走倍率 */
test.setTimeout(scaledTimeout('TEST_TOTAL', 1_800_000));

const ALL_CASES: readonly CaseDef[] = buildAccessoryLabCases();
if (ALL_CASES.length !== ACCESSORY_LAB_MATRIX_COUNTS.cases) {
  throw new Error(`doc55.accessories.lab 应有 ${ACCESSORY_LAB_MATRIX_COUNTS.cases} 个 case，实际 ${ALL_CASES.length}`);
}

// ---------------------------------------------------------------------------
// 按 case 选择 / 分片（60 号 §8.2）
// ---------------------------------------------------------------------------

interface CaseGroup {
  readonly label: string;
  readonly cases: readonly CaseDef[];
}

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
  // 不在计划里（单条 spec 诊断运行）：按持物配置分组（每组四向 4 个 case）
  return ACCESSORY_LAB_CONFIGS.map((config) => ({
    label: config.id,
    cases: ALL_CASES.filter((c) => c.parameters.configId === config.id),
  })).filter((group) => group.cases.length > 0);
}

// ---------------------------------------------------------------------------
// 证据与断言
// ---------------------------------------------------------------------------

/** 每一帧：artifactId 指向本案帧产物、文件在、大小 / sha256 一致、产物帧号 / 时刻 / 渲染提交号与采样一致；每帧都有 ×3 局部放大 */
function expectEveryFrameIsReal(outRoot: string, report: RunCaseReport): void {
  expect(report.frames.length, `${report.caseDef.id}: 固定相位采样帧数（阻塞原因：${report.blockedReason ?? '无'}）`).toBe(GARMENT_FRAMES_PER_CASE);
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
  const seqs = report.frames.map((f) => f.renderSeq);
  expect(new Set(seqs).size, `${report.caseDef.id}: 每个相位的 renderSeq 应互不相同`).toBe(seqs.length);
  const details = report.artifacts.filter((a) => a.kind === 'frame-detail');
  expect(details.length, '局部放大的件数').toBe(report.frames.length);
  for (const d of details) {
    expect(readFileSync(join(outRoot, report.caseHash, d.path)).byteLength, `局部放大 ${d.path} 的大小`).toBe(d.sizeBytes);
    expect(d.scale, '局部放大倍率').toBe(3);
    expect(d.frame, '局部放大属于哪一帧').toBeDefined();
  }
}

interface OcclusionEvidence {
  readonly frontId: string;
  readonly backId: string;
  readonly frontPaintsAbove: boolean | null;
  readonly frontVisible: boolean;
  readonly backVisible: boolean;
  readonly frontOpacity: number;
  readonly backOpacity: number;
  readonly overlapAlpha: { readonly coverage: number; readonly meanAlpha: number } | null;
}

interface AccessoryStats {
  readonly maxGap: number;
  readonly minCoverage: number;
  readonly maxCoverage: number;
  readonly minMeanAlpha: number;
  readonly maxMeanAlpha: number;
  readonly frontPaintIndex: number;
  readonly backPaintIndex: number;
  readonly d02: { verdict: string; actual: number | undefined; limit: number | undefined; reason: string };
  readonly d09: { verdict: string; actual: number | undefined; reason: string };
}

/** 逐帧核对 D02 / D09 的实测证据：握点距离可由锚点复算、分层像素证据每帧都在且真的覆盖了重叠区 */
function expectPerFrameEvidence(report: RunCaseReport): AccessoryStats {
  const params = report.caseDef.parameters as {
    expectedItems: readonly AccessoryLabItem[];
    expectedBackpack?: boolean;
    occlusionRules: readonly { frontAnchorId: string; backAnchorId: string }[];
    attachments: readonly { parentAnchorId: string; itemAnchorId: string }[];
  };
  const expectedBackpack = params.expectedBackpack === true;
  if (expectedBackpack) {
    expect(params.expectedItems.length, `${report.caseDef.id}: 背包 case 不应声明手持物`).toBe(0);
    expect(params.attachments.length, `${report.caseDef.id}: 背包 case 的 D02 规则数`).toBe(0);
  } else {
    expect(params.expectedItems.length, `${report.caseDef.id}: 声明的持物件数`).toBeGreaterThan(0);
    expect(params.attachments.length, `${report.caseDef.id}: D02 附着规则数`).toBe(params.expectedItems.length);
  }
  expect(params.occlusionRules.length, `${report.caseDef.id}: D09 遮挡规则数`).toBe(1);
  let maxGap = 0;
  let minCoverage = Number.POSITIVE_INFINITY;
  let maxCoverage = Number.NEGATIVE_INFINITY;
  let minMeanAlpha = Number.POSITIVE_INFINITY;
  let maxMeanAlpha = Number.NEGATIVE_INFINITY;
  let frontPaintIndex = Number.NaN;
  let backPaintIndex = Number.NaN;
  for (const sample of report.frames) {
    const byId = new Map(sample.anchors.map((a) => [a.id, a] as const));
    // ---- D02：每一帧每只手都有掌心锚点与持物握点锚点（同一次渲染提交），距离有限
    if (!expectedBackpack) {
      for (const spec of params.attachments) {
        const palm = byId.get(spec.parentAnchorId);
        const item = byId.get(spec.itemAnchorId);
        expect(palm, `${report.caseDef.id} frame ${sample.frame}: 缺掌心锚点 ${spec.parentAnchorId}`).toBeDefined();
        expect(item, `${report.caseDef.id} frame ${sample.frame}: 缺持物锚点 ${spec.itemAnchorId}`).toBeDefined();
        expect(palm!.p.space, `${report.caseDef.id} frame ${sample.frame}: 掌心锚点空间`).toBe('svg');
        expect(item!.p.space, `${report.caseDef.id} frame ${sample.frame}: 持物锚点空间`).toBe('svg');
        expect(item!.meta?.anchor, `${report.caseDef.id} frame ${sample.frame}: 持物锚点来自真实握点`).toBe('grip');
        const gap = Math.hypot(palm!.p.x - item!.p.x, palm!.p.y - item!.p.y);
        expect(Number.isFinite(gap), `${report.caseDef.id} frame ${sample.frame}: ${spec.parentAnchorId} ↔ ${spec.itemAnchorId} 距离有限`).toBe(true);
        maxGap = Math.max(maxGap, gap);
      }
    }
    // 真实渲染出来的持物 / 背包与声明一致（adapter 已核对，这里再从样本状态复算一遍）
    const items = sample.state.items as readonly { hand: string; kind: string; itemId: string }[] | undefined;
    expect(Array.isArray(items) && items!.length === params.expectedItems.length, `${report.caseDef.id} frame ${sample.frame}: state.items 件数`).toBe(true);
    if (expectedBackpack) {
      const backpack = sample.state.backpack as { layers?: readonly { layer: string; bagId: string }[] } | undefined;
      expect(Array.isArray(backpack?.layers) && backpack!.layers!.length > 0, `${report.caseDef.id} frame ${sample.frame}: state.backpack.layers`).toBe(true);
      expect(backpack!.layers!.every((entry) => typeof entry.bagId === 'string' && entry.bagId.length > 0), `${report.caseDef.id} frame ${sample.frame}: backpack bagId`).toBe(true);
    }

    // ---- D09：每一帧都有真实遮挡证据（DOM 顺序 + 有效透明度 + 重叠区像素 alpha），不是「有截图」就算过
    const rule = params.occlusionRules[0]!;
    const front = byId.get(rule.frontAnchorId);
    const back = byId.get(rule.backAnchorId);
    expect(typeof front?.zIndex, `${report.caseDef.id} frame ${sample.frame}: 前层 ${rule.frontAnchorId} 必须有文档序 zIndex`).toBe('number');
    expect(typeof back?.zIndex, `${report.caseDef.id} frame ${sample.frame}: 后层 ${rule.backAnchorId} 必须有文档序 zIndex`).toBe('number');
    expect(front!.meta?.layer, `${report.caseDef.id} frame ${sample.frame}: 前层锚点来自分层证据`).toBe(true);
    expect(back!.meta?.layer, `${report.caseDef.id} frame ${sample.frame}: 后层锚点来自分层证据`).toBe(true);
    if (Number.isNaN(frontPaintIndex)) {
      frontPaintIndex = front!.zIndex!;
      backPaintIndex = back!.zIndex!;
    }
    expect(front!.zIndex!, `${report.caseDef.id} frame ${sample.frame}: 前层文档序 > 后层`).toBeGreaterThan(back!.zIndex!);
    const list = sample.state.occlusion as readonly OcclusionEvidence[] | undefined;
    expect(Array.isArray(list), `${report.caseDef.id} frame ${sample.frame}: state.occlusion 必须是数组`).toBe(true);
    const ev = list!.find((e) => e.frontId === rule.frontAnchorId && e.backId === rule.backAnchorId);
    expect(ev, `${report.caseDef.id} frame ${sample.frame}: 缺遮挡证据 ${rule.frontAnchorId} > ${rule.backAnchorId}`).toBeDefined();
    expect(ev!.frontPaintsAbove, `${report.caseDef.id} frame ${sample.frame}: 文档序 frontPaintsAbove`).toBe(true);
    expect(ev!.frontVisible, `${report.caseDef.id} frame ${sample.frame}: 前层可见`).toBe(true);
    expect(ev!.backVisible, `${report.caseDef.id} frame ${sample.frame}: 后层可见`).toBe(true);
    expect(ev!.frontOpacity, `${report.caseDef.id} frame ${sample.frame}: 前层有效透明度`).toBeGreaterThanOrEqual(0.5);
    expect(ev!.overlapAlpha, `${report.caseDef.id} frame ${sample.frame}: 必须有真实像素证据（overlapAlpha 不能为 null）`).not.toBeNull();
    const coverage = ev!.overlapAlpha!.coverage;
    const meanAlpha = ev!.overlapAlpha!.meanAlpha;
    expect(Number.isFinite(coverage) && coverage >= 0.5, `${report.caseDef.id} frame ${sample.frame}: 重叠区 alpha 覆盖率 ${String(coverage)} 应 ≥ 0.5`).toBe(true);
    expect(Number.isFinite(meanAlpha) && meanAlpha > 0 && meanAlpha <= 1 + 1e-9, `${report.caseDef.id} frame ${sample.frame}: 重叠区平均 alpha ${String(meanAlpha)}`).toBe(true);
    minCoverage = Math.min(minCoverage, coverage);
    maxCoverage = Math.max(maxCoverage, coverage);
    minMeanAlpha = Math.min(minMeanAlpha, meanAlpha);
    maxMeanAlpha = Math.max(maxMeanAlpha, meanAlpha);
  }

  const automatic = report.assertions.filter((a) => a.id !== D12);
  expect(automatic.map((a) => a.id).sort(), `${report.caseDef.id}: 声明的自动检测器`).toEqual((expectedBackpack ? [D09] : [D02, D09]).sort());
  for (const a of automatic) {
    expect(a.id, `${report.caseDef.id}: 不应出现 runner 的事件覆盖检查`).not.toBe('Runner_EventCoverage');
    expect(a.verdict, `${report.caseDef.id}: ${a.id} ${a.reason ?? ''}`).toBe('PASS');
    expect(Number.isFinite(a.actual), `${report.caseDef.id}: ${a.id} 应给出实测值（${a.reason ?? ''}）`).toBe(true);
  }
  const d02Assertion = expectedBackpack ? undefined : assertionOf(report, D02)!;
  if (d02Assertion) {
    expect(d02Assertion.metric, `${report.caseDef.id}: D02 指标`).toBe('attachment_gap');
    expect(d02Assertion.unit, `${report.caseDef.id}: D02 单位`).toBe('svg');
    expect(d02Assertion.limit, `${report.caseDef.id}: D02 移动上限`).toBe(1.5);
    expect(Math.abs((d02Assertion.actual ?? 0) - maxGap), `${report.caseDef.id}: D02 实测值 ${String(d02Assertion.actual)} 应等于逐帧复算的最大握点差 ${maxGap.toFixed(4)}`).toBeLessThanOrEqual(5e-4);
    expect(d02Assertion.frameIds ?? [], `${report.caseDef.id}: D02 不应有失败帧`).toEqual([]);
  }

  const d09 = assertionOf(report, D09)!;
  expect(d09.metric, `${report.caseDef.id}: D09 指标`).toBe('occlusion_violations');
  expect(d09.actual, `${report.caseDef.id}: D09 违规帧数`).toBe(0);
  expect(d09.limit, `${report.caseDef.id}: D09 上限`).toBe(0);
  expect(d09.reason ?? '', `${report.caseDef.id}: D09 必须同时有 DOM 顺序与逐帧像素证据`).toBe(
    `PASS on DOM order plus pixel evidence (${report.frames.length}/${report.frames.length} checks)`,
  );

  const review = assertionOf(report, D12);
  expect(review?.verdict, '没人看过：D12 必须是 BLOCKED').toBe('BLOCKED');
  expect(review?.reason ?? '', 'D12 的原因').toContain('visual review pending');
  expect(report.autoVerdict, `${report.caseDef.id}: 自动层结论`).toBe('PASS');
  expect(report.finalVerdict, '自动 PASS + 视觉审阅未签收不是最终 PASS').toBe('BLOCKED');
  expect(report.blockedReason ?? '', '最终结论的原因').toContain('visual review pending');
  expect(report.review, '不应伪造审阅记录').toBeUndefined();
  expect(report.sampleMode, `${report.caseDef.id}: 采样模式`).toBe('fixed-phase');
  return {
    maxGap,
    minCoverage,
    maxCoverage,
    minMeanAlpha,
    maxMeanAlpha,
    frontPaintIndex,
    backPaintIndex,
    d02: d02Assertion
      ? { verdict: d02Assertion.verdict, actual: d02Assertion.actual, limit: d02Assertion.limit, reason: d02Assertion.reason ?? '' }
      : { verdict: 'NA', actual: 0, limit: 0, reason: 'backpack case: no hand-held item' },
    d09: { verdict: d09.verdict, actual: d09.actual, reason: d09.reason ?? '' },
  };
}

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

interface AccessoryRow {
  caseId: string;
  caseHash: string;
  config: string;
  facing: string;
  frames: number;
  d02: AccessoryStats['d02'];
  d09: AccessoryStats['d09'];
  maxGap: number;
  minCoverage: number;
  maxCoverage: number;
  minMeanAlpha: number;
  maxMeanAlpha: number;
  frontPaintIndex: number;
  backPaintIndex: number;
}

async function runAccessoryGroup(page: Page, testInfo: TestInfo, group: CaseGroup): Promise<void> {
  const bridge: LabBridge = await openLab(page);
  const run = await VisualRun.open(page, { testInfo, inputFingerprint: await visualInputFingerprint(ACCESSORY_LAB_DEPENDENCIES, repoRootOf()) });
  const adapter = new LabAccessoryPageAdapter({ bridge });
  const started = Date.now();
  const reports: RunCaseReport[] = [];
  for (const testCase of group.cases) {
    const report = await run.runCase(testCase, adapter);
    reports.push(report);
  }
  const result = await run.finish({ testInfo });
  const rows: AccessoryRow[] = [];
  for (const report of reports) {
    expectEveryFrameIsReal(result.outRoot, report);
    const stats = expectPerFrameEvidence(report);
    const config = String(report.caseDef.id.split('.')[3] ?? '');
    rows.push({
      caseId: report.caseDef.id,
      caseHash: report.caseHash,
      config,
      facing: String(report.caseDef.view.facing),
      frames: report.frames.length,
      d02: stats.d02,
      d09: stats.d09,
      maxGap: stats.maxGap,
      minCoverage: stats.minCoverage,
      maxCoverage: stats.maxCoverage,
      minMeanAlpha: stats.minMeanAlpha,
      maxMeanAlpha: stats.maxMeanAlpha,
      frontPaintIndex: stats.frontPaintIndex,
      backPaintIndex: stats.backPaintIndex,
    });
  }
  expectReportHtml(result, reports);
  await testInfo.attach(`${group.label} accessory browser metrics`, {
    body: Buffer.from(JSON.stringify({ scenario: ACCESSORY_LAB_SCENARIO_ID, matrix: ACCESSORY_LAB_MATRIX_COUNTS, cases: rows }, null, 2)),
    contentType: 'application/json',
  });
  const bytes = reports.reduce((sum, r) => sum + r.artifacts.reduce((s, a) => s + a.sizeBytes, 0), 0);
  const lines = rows.map(
    (r) =>
      `${r.caseId}: D02 ${r.d02.verdict} gap ${String(r.d02.actual)} · D09 ${r.d09.verdict} (${r.d09.reason}) · ` +
      `alpha coverage ${r.minCoverage.toFixed(3)}–${r.maxCoverage.toFixed(3)} mean ${r.minMeanAlpha.toFixed(3)}–${r.maxMeanAlpha.toFixed(3)} · ` +
      `paint ${r.backPaintIndex}<${r.frontPaintIndex} · ${r.frames} frames`,
  );
  console.log(
    `[accessory-browser] ${group.label}: ${rows.length} case(s), ${rows.reduce((s, r) => s + r.frames, 0)} frames, ${Date.now() - started} ms, ${(bytes / 1024 / 1024).toFixed(1)} MiB, report ${result.htmlPath}\n[accessory-browser]   ${lines.join('\n[accessory-browser]   ')}`,
  );
}

const GROUPS = buildGroups();

test.describe('55 号 H-11 持物与分层遮挡（浏览器通道）：D02 握点附着 + D09 DOM 序与真实像素 alpha 覆盖率', () => {
  for (const group of GROUPS) {
    test(`${group.label}：${group.cases.map((c) => c.id).join(', ')} @motion-lab`, async ({ page }, testInfo) => {
      await runAccessoryGroup(page, testInfo, group);
    });
  }
});
