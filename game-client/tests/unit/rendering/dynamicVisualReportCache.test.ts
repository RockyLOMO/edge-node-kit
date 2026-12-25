/**
 * 60 号报告的增量派生（采集路径 `cacheDerived`）：同一个证据根被多次 finish（一条 spec 的服饰矩阵 288 个 case 分成 8 个分片）
 * 时，旧 case 的原始产物没变、派生产物还在盘上就沿用进程内缓存的视图，不再对每个旧 case 重算联系表 PNG。
 * 默认（visual:review / 单测）仍然每次从原始证据重新派生，行为不变。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { NodeFileCaptureSink } from '../../dynamic-visual/capture/frames.js';
import { POLICY_VERSION, PROTOCOL_VERSION, type CaseRunReport, type FrameSample, type ReviewManifest } from '../../dynamic-visual/core/types.js';
import { writeRunManifest } from '../../dynamic-visual/report/manifest.js';
import { buildReportView } from '../../dynamic-visual/report/html.js';
import { createImage, encodePng } from '../../dynamic-visual/report/png.js';

const tempRoots: string[] = [];
afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}
const sha256Hex = (input: string | Uint8Array): string => createHash('sha256').update(input).digest('hex');
const solidPng = (w: number, h: number, color: [number, number, number, number]): Uint8Array => encodePng(createImage(w, h, color));
const PENDING = 'visual review pending: visual review pending: human or vision-capable agent sign-off is required';

function buildCase(root: string, id: string): CaseRunReport {
  const caseKey = JSON.stringify({ id, seed: 1 });
  const caseHash = sha256Hex(caseKey);
  const sink = new NodeFileCaptureSink(join(root, caseHash), { dpr: 1 });
  const frames: FrameSample[] = [];
  for (let i = 0; i < 4; i++) {
    const entry = sink.saveFrame({
      frame: i,
      tMs: i * 32,
      renderSeq: 100 + i,
      png: solidPng(64, 40, [(i * 40 + 30) % 256, 90, 180, 255]),
      width: 64,
      height: 40,
      viewport: { x: 0, y: 0, width: 640, height: 480, space: 'css-px' },
    });
    const rootPt = { x: i * 2, y: 5, space: 'world' as const };
    frames.push({
      frame: i,
      tMs: i * 32,
      renderSeq: 100 + i,
      events: [],
      anchors: [{ id: 'head', p: { x: 10 + i, y: 6, space: 'css-px' }, ownerId: 'cat-body', visible: true, zIndex: 1 }],
      root: rootPt,
      trace: [{ x: 0, y: 5, space: 'world' }, rootPt],
      plannedTrace: [{ x: 0, y: 5, space: 'world' }, { x: 8, y: 5, space: 'world' }],
      state: { moving: i < 3 },
      artifactId: entry.id,
    });
  }
  return {
    caseKey,
    caseHash,
    caseDef: {
      id,
      subject: { kind: 'animal', id: 'cat', geometryKey: 'cat-v1' },
      actionId: 'walk',
      view: { id: 'side', facing: 'right', zoom: 1, dpr: 1 },
      timeline: { kind: 'cycle', phases: 4, minFrames: 4, sampleMode: 'fixed-phase' },
      seed: 1,
      adapterId: 'adapter-test',
      dependencies: ['game-client/src/renderers/actor/pets.ts'],
      assertionIds: ['D12_VisualReviewCheck'],
      parameters: { bounds: { minX: -2, minY: -2, maxX: 20, maxY: 20 } },
    },
    adapterId: 'adapter-test',
    adapterVersion: '1.0.0',
    frames,
    assertions: [{ id: 'D12_VisualReviewCheck', verdict: 'BLOCKED', frameIds: [], reason: 'visual review pending: human or vision-capable agent sign-off is required' }],
    artifacts: [...sink.artifacts],
    autoVerdict: 'PASS',
    finalVerdict: 'BLOCKED',
    blockedReason: PENDING,
    durationMs: 12,
    sampleMode: 'fixed-phase',
  };
}

function makeManifest(cases: CaseRunReport[], notes?: string): ReviewManifest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    policyVersion: POLICY_VERSION,
    runId: 'run-cache-test',
    generatedAt: '2026-12-17T00:00:00.000Z',
    ...(notes ? { notes } : {}),
    cases,
  } as ReviewManifest;
}

describe('60 号报告视图缓存（采集路径的增量派生）', () => {
  it('同根二次 finish：原始产物与派生产物都没变时沿用缓存视图；默认路径仍旧每次重新派生', () => {
    const root = tempDir('xw-dv-cache-');
    const first = buildCase(root, 'cat-walk-a');
    writeRunManifest(root, makeManifest([first]));
    const r1 = buildReportView(root, { cacheDerived: true, generatedAt: '2026-12-17T00:00:00.000Z' });
    expect(r1.registered).toBe(true);
    expect(r1.views[0]!.sheets.length).toBeGreaterThan(0);
    // 第二次：同一个 case，派生产物在盘上 → 缓存命中（沿用同一份帧 / 联系表视图，不重新解 PNG）
    const r2 = buildReportView(root, { cacheDerived: true, generatedAt: '2026-12-17T00:00:00.000Z' });
    expect(r2.views[0]!.sheets).toBe(r1.views[0]!.sheets);
    expect(r2.views[0]!.frames).toBe(r1.views[0]!.frames);
    // 默认路径（review / 单测）不开缓存：每次重新派生，是新的视图
    const r3 = buildReportView(root, { generatedAt: '2026-12-17T00:00:00.000Z' });
    expect(r3.views[0]!.sheets).not.toBe(r1.views[0]!.sheets);
    expect(r3.views[0]!.sheets.map((s) => s.entry.sha256)).toEqual(r1.views[0]!.sheets.map((s) => s.entry.sha256));
  });

  it('派生产物被删 / 原始 case 变了 → 缓存失效并重新派生', () => {
    const root = tempDir('xw-dv-cache-');
    const first = buildCase(root, 'cat-walk-b');
    writeRunManifest(root, makeManifest([first]));
    const r1 = buildReportView(root, { cacheDerived: true, generatedAt: '2026-12-17T00:00:00.000Z' });
    const sheet = r1.views[0]!.sheets[0]!;
    const sheetAbs = join(root, sheet.file);
    expect(existsSync(sheetAbs)).toBe(true);
    rmSync(sheetAbs);
    const r2 = buildReportView(root, { cacheDerived: true, generatedAt: '2026-12-17T00:00:00.000Z' });
    expect(r2.views[0]!.sheets).not.toBe(r1.views[0]!.sheets);
    expect(existsSync(sheetAbs)).toBe(true);
    expect(readFileSync(sheetAbs).byteLength).toBe(sheet.entry.sizeBytes);
    // 原始 case 报告内容变了（指纹变）→ 不沿用旧视图
    const changed = { ...first, caseDef: { ...first.caseDef, parameters: { ...first.caseDef.parameters, note: 'changed' } } };
    writeRunManifest(root, makeManifest([changed]));
    const r3 = buildReportView(root, { cacheDerived: true, generatedAt: '2026-12-17T00:00:00.000Z' });
    expect(r3.views[0]!.sheets).not.toBe(r2.views[0]!.sheets);
    expect(r3.views[0]!.report.caseDef.parameters.note).toBe('changed');
  });
});
