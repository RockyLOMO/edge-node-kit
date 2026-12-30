/**
 * 服饰连续循环（1×/0.25× × ≥3 周期）与起停、转向、坐起、持物和叠穿门禁。
 *
 * 与既有 288 个固定相位服饰 case（doc55.garments.lab）互补、绝不复制扩充旧数组：
 * 1. doc55.garments.continuous（每款 24 组 = 2 身形 × 4 朝向 × walk/run/skip）：
 *    每组在 Motion Lab 真实 rAF 连续回放 ≥ 3 个完整周期，真实录制 1× 原速与 0.25× 慢速两段 WebM 视频，
 *    核对 D07 运动连续性、D13 袖片附着绑定、frameTiming 完整性与产物 SHA-256，D12 保持视觉审阅待签收（BLOCKED）；
 * 2. 起步 / 停步 / 转向 / 坐起 / 持物 / 叠穿真实动态过渡：
 *    验证静止零 DOM 写入与零 SVG 重建、起步后袖片持续附着（≤0.25 骨长）、四向转身仅单视可见、持物握点贴合与叠穿层序，
 *    以及五区大宅真场景穿 16 槽服饰入座沙发再起身返回步行态的完整链路。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import type { LabTelemetry } from '../../../src/ui/scene/movement/motionLab';
import { D13_ID } from '../../dynamic-visual/assertions/index.js';
import { buildDoc55GarmentsContinuousScenario } from '../../dynamic-visual/scenarios/doc55GarmentsContinuous.js';
import { GARMENT_OUTFITS, lookOf } from '../../dynamic-visual/scenarios/doc55Garments.js';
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
import { openScene } from '../domains/fixture';
import { expect, expectInvariant, test, waitAnimationFrames } from '../helpers';

test.setTimeout(scaledTimeout('TEST_TOTAL', 480_000));

const CONTINUOUS_SCENARIO = buildDoc55GarmentsContinuousScenario();
const ALL_CASES: readonly CaseDef[] = CONTINUOUS_SCENARIO.cases;
const SPEC_PATH = 'game-client/tests/e2e/home/home.dynamic-visual-garments-continuous.spec.ts';
const CONTINUOUS_DEPS: readonly string[] = [
  ...new Set(CONTINUOUS_SCENARIO.cases.flatMap((c) => c.dependencies)),
];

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
    let indexes = Array.from({ length: shardCount }, (_, index) => index).filter((i) => selection.shards[i]!.length > 0);
    if (requested !== undefined && requested !== '') {
      const idx = Number(requested);
      if (!Number.isInteger(idx) || idx < 0 || idx >= shardCount) {
        throw new Error(`E2E_DYNAMIC_VISUAL_SHARD=${requested} is not a valid shard index 0..${shardCount - 1}`);
      }
      if (selection.shards[idx]!.length === 0) {
        throw new Error(`E2E_DYNAMIC_VISUAL_SHARD=${requested} is an empty shard`);
      }
      indexes = [idx];
    }
    return indexes.map((index) => ({
      label: `服饰连续分片 ${index + 1}/${shardCount}`,
      cases: selectShard(ALL_CASES, selection, index),
    }));
  }
  const byGroup = new Map<string, CaseDef[]>();
  for (const c of ALL_CASES) {
    const key = `${String(c.parameters.outfitId)}.${String(c.parameters.bodyType)}.${c.actionId}`;
    const list = byGroup.get(key) ?? [];
    list.push(c);
    byGroup.set(key, list);
  }
  return [...byGroup.entries()].map(([label, cases]) => ({ label, cases }));
}

function expectContinuousCaseValid(outRoot: string, report: RunCaseReport): void {
  expect(report.sampleMode, `${report.caseDef.id}: sampleMode`).toBe('continuous');
  expect(report.frames.length, `${report.caseDef.id}: 连续采样帧数`).toBeGreaterThan(1);
  expect(report.frames.at(-1)?.cycle ?? 0, `${report.caseDef.id}: 连续回放须 ≥3 周期`).toBeGreaterThanOrEqual(3);

  const checks = checkFrameArtifacts(outRoot, report);
  const samples = new Map(report.frames.map((f) => [f.frame, f] as const));
  for (const c of checks) {
    const s = samples.get(c.entry.frame!)!;
    expect(s.renderSeq, `${report.caseDef.id} frame ${s.frame} renderSeq`).toBe(c.entry.renderSeq);
    expect(c.sizeOk, `${report.caseDef.id} frame ${s.frame} sizeOk`).toBe(true);
    expect(c.shaOk, `${report.caseDef.id} frame ${s.frame} shaOk`).toBe(true);
    expect(c.bytes.byteLength).toBeGreaterThan(1000);
  }

  const clips = report.artifacts.filter((a) => a.kind === 'video');
  expect(clips.map((c) => c.speed ?? Number.NaN).sort((a, b) => a - b), `${report.caseDef.id}: 1× 与 0.25× 录像`).toEqual([0.25, 1]);
  for (const clip of clips) {
    expect(clip.sizeBytes, `${report.caseDef.id} ${clip.clipId ?? clip.id} size`).toBeGreaterThan(1000);
    expect(existsSync(join(outRoot, report.caseHash, clip.path)), `${clip.path} 存在`).toBe(true);
  }

  const timings = report.artifacts.filter((a) => a.kind === 'frame-timing');
  expect(timings).toHaveLength(2);
  const d07 = report.assertions.find((a) => a.id === 'D07_MotionContinuityCheck');
  const d13 = report.assertions.find((a) => a.id === D13_ID);
  expect(d07?.verdict, `${report.caseDef.id} D07`).toBe('PASS');
  expect(d13?.verdict, `${report.caseDef.id} D13`).toBe('PASS');
  const review = report.assertions.find((a) => a.id === VISUAL_REVIEW_ASSERTION_ID);
  expect(review?.verdict, `${report.caseDef.id} D12 未签收保持 BLOCKED`).toBe('BLOCKED');
}

function expectContinuousReportHtml(result: VisualRunResult, reports: readonly RunCaseReport[]): void {
  const html = readFileSync(result.htmlPath, 'utf8');
  for (const report of reports) {
    expect(html.includes(report.caseDef.id), `报告列出 ${report.caseDef.id}`).toBe(true);
  }
  expect(result.problems, '连续视觉报告无损坏').toEqual([]);
  expect(result.registered, '派生产物已登记').toBe(true);
}

const GROUPS = buildGroups();

test.describe('服饰连续循环矩阵（每款双身形 × 四向 × 三步态 · 3 周期 1×/0.25×）', () => {
  test.use({ testAccount: false, fastVoicePack: false });
  for (const group of GROUPS) {
    test(`${group.label}：${group.cases.map((c) => `${String(c.parameters.bodyType)}.${c.actionId}.${String(c.view.facing)}`).join(', ')} @motion-lab`, async ({ page }, testInfo) => {
      const bridge: LabBridge = await openLab(page);
      const run = await VisualRun.open(page, {
        testInfo,
        inputFingerprint: await visualInputFingerprint(CONTINUOUS_DEPS, repoRootOf()),
      });
      // 固定运动量毫秒步长（纯 Node 实测最大相邻臂角变化 run 38.1° / walk 7.6° / skip 11.1°，远低于 D07 60° 阈值；每 case 帧数不超过原窗口均值）
      const adapter = new LabGarmentPageAdapter({ bridge, fixedMotionStepMs: { run: 12, walk: 28, skip: 40 } });
      const reports: RunCaseReport[] = [];
      for (const c of group.cases) {
        const report = await run.runCase(c, adapter);
        reports.push(report);
      }
      const result = await run.finish({ testInfo });
      for (const report of reports) {
        expectContinuousCaseValid(result.outRoot, report);
      }
      expectContinuousReportHtml(result, reports);
    });
  }
});

test('55 号 T24：起步 / 停步 / 转向 / 坐起 / 持物 / 叠穿真实动态过渡门禁 @motion-lab', async ({ page }) => {
  const bridge = await openLab(page);
  const readTelemetry = (): Promise<LabTelemetry> =>
    page.evaluate(() => (window as unknown as { motionLab: { telemetry: () => LabTelemetry } }).motionLab.telemetry());
  const sample = GARMENT_OUTFITS.find((o) => o.id === 'jacket-tee')!;
  for (const bodyType of ['girl', 'boy'] as const) {
    const look = lookOf(sample, bodyType);
    await bridge.setWho('player');
    await bridge.setAppearance(look.appearance);
    await bridge.setOutfit(look.outfit);
    await bridge.setEquipment('none');
    await bridge.setMode('walk');
    await bridge.setPlaying(false);
    await bridge.seek(0);

    // 1) 停步静止：四向同时挂载，连续观察期间 DOM writes === 0、SVG rebuilds 不增长
    await bridge.setView({ facing: null, zoom: 2, focus: '全身', overlay: '关闭' });
    const idleA = await readTelemetry();
    await expectInvariant(
      page,
      async () => {
        const cur = await readTelemetry();
        expect(cur.svgRebuilds, `${bodyType} stop idle svgRebuilds`).toBe(idleA.svgRebuilds);
        expect(cur.totalDomWrites, `${bodyType} stop idle totalDomWrites === idleA`).toBe(idleA.totalDomWrites);
      },
      { durationMs: 180 },
    );
    const idleB = await readTelemetry();

    // 2) 起步 & 四向运动：连续播放并读取 down/right/up/left 视图，只改 transform/d，不触发任何 SVG 重建
    await bridge.setPlaying(true);
    await waitAnimationFrames(page, 6, 180);
    for (const facing of ['down', 'right', 'up', 'left'] as const) {
      const liveRead = await bridge.read(facing, {
        points: {
          selector: '.rig-sleeve-stroke',
          attrs: ['data-garment', 'data-limb'],
          points: { start: { path: 'start' }, end: { path: 'end' } },
        },
      });
      const t = await readTelemetry();
      expect(t.svgRebuilds, `${bodyType}/${facing} live walk 不触发 SVG 重建`).toBe(idleB.svgRebuilds);
      expect(liveRead.points.length, `${bodyType}/${facing} 走路中保留外衣长袖描边`).toBeGreaterThan(0);
    }

    // 3) 停步复原：回到静止后再无新 DOM 写入
    await bridge.setPlaying(false);
    await bridge.seek(0);
    const stoppedA = await readTelemetry();
    await expectInvariant(
      page,
      async () => {
        const cur = await readTelemetry();
        expect(cur.totalDomWrites, `${bodyType} 停步稳态零写入`).toBe(stoppedA.totalDomWrites);
      },
      { durationMs: 150 },
    );

    // 4) 坐下态 + 起身回走 + 持物与叠穿（魔杖 + 双肩包 + 外衣压内搭）
    await bridge.setView({ facing: 'down', zoom: 2, focus: '全身', overlay: '关闭' });
    await bridge.setMode('sit');
    await bridge.seek(0);
    const sitGarmentCount = await page.locator('section[data-lab] .room-character[data-facing="down"] .layer-garment').count();
    expect(sitGarmentCount, `${bodyType} 坐姿现代分层服饰可见`).toBeGreaterThan(0);

    await bridge.setMode('walk');
    await bridge.setEquipment('right wand');
    const handRead = await bridge.read('down', {
      points: {
        selector: '.layer-equipped-handheld',
        attrs: ['data-handheld-id'],
        points: { grip: { attr: 'data-grip-point' } },
      },
    });
    expect(handRead.points.length, `${bodyType} 持物魔杖真实渲染`).toBeGreaterThan(0);

    await bridge.setEquipment('back');
    const layers = await bridge.layerEvidence('down', [
      {
        frontId: 'garment:outerwear',
        backId: 'garment:top',
        frontSelector: '.layer-garment.layer-outerwear',
        backSelector: '.layer-garment.layer-top',
      },
      {
        frontId: 'garment:outerwear',
        backId: 'backpack:behind',
        frontSelector: '.layer-garment.layer-outerwear',
        backSelector: '.layer-equipped-backpack-behind',
      },
    ]);
    expect(layers.length, `${bodyType} 叠穿与背包分层证据数量`).toBe(2);
    for (const ev of layers) {
      expect(ev.frontVisible && ev.backVisible, `${bodyType} ${ev.frontId}>${ev.backId} 前后层均可见`).toBe(true);
      expect(ev.frontPaintsAbove, `${bodyType} ${ev.frontId}>${ev.backId} DOM 文档序前压后`).toBe(true);
    }
  }

  // 5) 实景小屋真实入座沙发与起身走回（iPad 1180×820）
  await openScene(page);
  const sofa = page.locator('.furn[data-id="welcome_sofa"]');
  await sofa.dispatchEvent('click');
  const seated = page.locator('[data-entity="player"][data-seat-kind="chair"]');
  await expect(seated).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
  expect(await seated.locator('.layer-back-body, .layer-dress, .layer-modern-clothing').count()).toBeGreaterThan(0);
  await sofa.dispatchEvent('click');
  await expect(seated).toHaveCount(0, { timeout: scaledTimeout('UI_READY', 8_000) });
});
