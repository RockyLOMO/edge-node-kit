/**
 * 54 号 T16：35 项宠物专属行为（26 室内 + 9 户外）真实 Chromium 动态视觉验收（D01/D06/D07/D08/D12 + Node 通道一致性）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page, TestInfo } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { ALL_ASSERTIONS } from '../../dynamic-visual/assertions/index.js';
import { PetLabAdapter } from '../../dynamic-visual/adapters/pet.js';
import { VISUAL_REVIEW_ASSERTION_ID, type CaseDef } from '../../dynamic-visual/core/types.js';
import { runDynamicVisualCase, type RunCaseReport } from '../../dynamic-visual/core/runner.js';
import {
  DOC54_PET_ACTIONS_CASES,
  PET_ACTION_DEPENDENCIES,
} from '../../dynamic-visual/scenarios/doc54PetActions.js';
import { PET_FRAMES_PER_CASE } from '../../dynamic-visual/scenarios/doc57Pets.js';
import { expect, test } from '../helpers';
import {
  VisualRun,
  assertShardsCoverSelection,
  checkFrameArtifacts,
  dynamicVisualSelectionFor,
  openLab,
  selectShard,
  specPathOf,
  visualInputFingerprint,
  type VisualRunResult,
} from '../domains/dynamicVisual';
import { LabPetPageAdapter } from '../domains/labPetAdapter';

const repoRootOf = (): string => fileURLToPath(new URL('../../../..', import.meta.url));
const SPEC_PATH = 'game-client/tests/e2e/home/home.dynamic-visual-pet-actions.spec.ts';
const D12 = VISUAL_REVIEW_ASSERTION_ID;
/** 一条测试一个分片（最多 18 个 case × 33 帧 + Node 对照）；按 TEST_TOTAL 走机器倍率。6 个动态视觉 spec 里只有这里漏了，
 *  2026-12-19 第 6 轮在本机（倍率 1，限 240 秒）一个分片空着也要约 300–330 秒，并发下超时 */
test.setTimeout(scaledTimeout('TEST_TOTAL', 1_500_000));

const nodeCache = new Map<string, Promise<RunCaseReport>>();
function nodeReport(testCase: CaseDef): Promise<RunCaseReport> {
  let cached = nodeCache.get(testCase.id);
  if (!cached) {
    cached = (async () => {
      const globals = globalThis as Record<string, unknown>;
      const prevDocument = globals.document;
      const prevWindow = globals.window;
      globals.document = { documentElement: { dataset: { motion: 'on' } } };
      globals.window = { matchMedia: () => ({ matches: false }) };
      try {
        return await runDynamicVisualCase(testCase, new PetLabAdapter(), ALL_ASSERTIONS, new AbortController().signal);
      } finally {
        if (prevDocument === undefined) delete globals.document;
        else globals.document = prevDocument;
        if (prevWindow === undefined) delete globals.window;
        else globals.window = prevWindow;
      }
    })();
    nodeCache.set(testCase.id, cached);
  }
  return cached;
}

function buildGroups(): { readonly label: string; readonly cases: readonly CaseDef[] }[] {
  const selection = dynamicVisualSelectionFor(SPEC_PATH);
  if (selection) {
    assertShardsCoverSelection(DOC54_PET_ACTIONS_CASES, selection, selection.shards.map((_, i) => i));
    const requested = process.env.E2E_DYNAMIC_VISUAL_SHARD;
    let indexes = selection.shards.map((_, i) => i).filter((i) => selection.shards[i]!.length > 0);
    if (requested !== undefined && requested !== '') {
      const idx = Number(requested);
      if (!Number.isInteger(idx) || idx < 0 || idx >= selection.shards.length) {
        throw new Error(`E2E_DYNAMIC_VISUAL_SHARD=${requested} invalid`);
      }
      indexes = [idx];
    }
    return indexes.map((i) => ({ label: `分片 ${i + 1}/${selection.shards.length}`, cases: selectShard(DOC54_PET_ACTIONS_CASES, selection, i) }));
  }
  const bySpecies = new Map<string, CaseDef[]>();
  for (const c of DOC54_PET_ACTIONS_CASES) {
    const k = String(c.subject.id);
    const list = bySpecies.get(k) ?? [];
    list.push(c);
    bySpecies.set(k, list);
  }
  return [...bySpecies.entries()].map(([label, cases]) => ({ label, cases }));
}

function expectEveryFrameIsReal(outRoot: string, report: RunCaseReport): void {
  // 帧数少了多半是采集中途停下：把 report.blockedReason 带出来，不然只剩一个 frameCount 对不上
  expect(report.frames.length, `${report.caseDef.id}: frameCount${report.blockedReason ? `（${report.blockedReason}）` : ''}`).toBe(PET_FRAMES_PER_CASE);
  const checks = checkFrameArtifacts(outRoot, report);
  expect(checks.filter((c) => !c.sizeOk || !c.shaOk), `${report.caseDef.id}: corrupted artifacts`).toEqual([]);
  for (const f of report.frames) {
    expect(f.artifactId).toBeTruthy();
  }
}

async function runGroup(page: Page, testInfo: TestInfo, cases: readonly CaseDef[]): Promise<void> {
  expect(specPathOf(testInfo)).toBe(SPEC_PATH);
  const bridge = await openLab(page);
  const run = await VisualRun.open(page, {
    testInfo,
    inputFingerprint: await visualInputFingerprint(PET_ACTION_DEPENDENCIES, repoRootOf()),
  });
  const adapter = new LabPetPageAdapter({ bridge });
  const reports: RunCaseReport[] = [];
  for (const testCase of cases) {
    const report = await run.runCase(testCase, adapter);
    reports.push(report);
  }
  const result: VisualRunResult = await run.finish({ testInfo });
  for (const report of reports) {
    expectEveryFrameIsReal(result.outRoot, report);
    const auto = report.assertions.filter((a) => a.id !== D12);
    expect(auto.length).toBeGreaterThan(0);
    for (const ba of auto) {
      expect(ba.verdict, `${report.caseDef.id} ${ba.id}: ${ba.reason ?? ''}`).toBe('PASS');
    }
    const nr = await nodeReport(report.caseDef);
    for (let i = 0; i < report.frames.length; i++) {
      const bf = report.frames[i]!;
      const nf = nr.frames[i]!;
      for (const ba of bf.anchors) {
        const na = nf.anchors.find((a) => a.id === ba.id && a.p.space === 'svg');
        if (!na || ba.p.space !== 'svg') continue;
        expect(Math.hypot(ba.p.x - na.p.x, ba.p.y - na.p.y), `${report.caseDef.id} ${ba.id} svg parity`).toBeLessThanOrEqual(0.02);
      }
    }
    const d12 = report.assertions.find((a) => a.id === D12);
    expect(d12?.verdict).toBe('BLOCKED');
  }
  const html = readFileSync(result.htmlPath, 'utf8');
  for (const name of ['manifest.json', 'metrics.json', 'summary.json', 'index.html']) {
    expect(existsSync(join(result.outRoot, name)), `${name} 应存在`).toBe(true);
  }
  const runManifest = readFileSync(join(result.outRoot, 'manifest.json'), 'utf8');
  for (const r of reports) {
    expect(html).toContain(r.caseDef.id);
    expect(runManifest).toContain(r.caseDef.id);
  }
}

test.describe('54 号 T16：35 项宠物专属行为动态视觉矩阵（真实浏览器 + Node Parity）', () => {
  for (const group of buildGroups()) {
    test(`${group.label}：${group.cases.map((c) => c.actionId).join(', ')} @motion-lab`, async ({ page }, testInfo) => {
      await runGroup(page, testInfo, group.cases);
    });
  }
});
