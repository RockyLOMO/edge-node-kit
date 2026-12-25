/**
 * 60 号 §11 的 U60-08（HTML：按主体 / 动作 / 方向 / 失败筛选、所有帧可定位、录像 / 局部放大 / 轨迹图、离线无网络、转义、
 * 错误资源显式标记）和 U60-07 的报告部分（产物哈希不符不渲染成证据、不登记派生产物）。
 * 用 NodeFileCaptureSink + writeRunManifest 造一趟真实的 run 目录（PNG 来自 report/png.ts 的编码器），再 buildReportView。
 * 全部纯 Node，不碰浏览器，只写临时目录。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { NodeFileCaptureSink } from '../../dynamic-visual/capture/frames.js';
import { POLICY_VERSION, PROTOCOL_VERSION, type CaseDef, type CaseRunReport, type ClipData, type FrameSample, type Point, type ReviewManifest, type ReviewRecord } from '../../dynamic-visual/core/types.js';
import { classifyCase, computeCaseStages, readRunManifest, writeRunManifest } from '../../dynamic-visual/report/manifest.js';
import {
  CASE_FILTERS,
  DERIVED_DETAIL_LABEL,
  MAX_DERIVED_DETAILS,
  buildOfflineHtmlReport,
  buildReportView,
  caseMatchesFilters,
  computeCoverage,
  escapeHtml,
  escapeJsonForScript,
} from '../../dynamic-visual/report/html.js';
import { PngError, createImage, cropImage, decodePng, downscaleArea, encodePng, samplePixel, upscaleNearest, type RasterImage } from '../../dynamic-visual/report/png.js';
import { buildContactSheets, contactSheetFileName, drawText, formatMs } from '../../dynamic-visual/report/contactSheet.js';
import { buildTrajectorySvg, niceStep, trajectoryFromFrames } from '../../dynamic-visual/report/trajectoryPlot.js';
import { applyReview, reviewStateOf, suggestReviewCommand, validateReview } from '../../dynamic-visual/report/review.js';
import { reviewCoverage } from '../../dynamic-visual/report/review-store.mjs';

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

// ---------------------------------------------------------------------------
// 造图：每一帧一种纯色（联系表解码回来按颜色认帧）
// ---------------------------------------------------------------------------

const FRAME_W = 64;
const FRAME_H = 40;
const frameColor = (n: number): [number, number, number, number] => [(n * 11 + 30) % 256, 60 + ((n * 5) % 100), 200 - ((n * 3) % 120), 255];

function solidPng(width: number, height: number, color: [number, number, number, number]): Uint8Array {
  return encodePng(createImage(width, height, color));
}

function webmBytes(): Uint8Array {
  const bytes = new Uint8Array(96);
  bytes.set([0x1a, 0x45, 0xdf, 0xa3], 0);
  bytes.fill(7, 4);
  return bytes;
}

function garbageBytes(): Uint8Array {
  const bytes = new Uint8Array(40);
  bytes.fill(0x41);
  return bytes;
}

function clipData(speed: number, endMs: number): ClipData {
  return {
    bytes: webmBytes(),
    mime: 'video/webm',
    frames: [
      { tMs: 0, scheduledMs: 0, seq: 0 },
      { tMs: 16, scheduledMs: 16, seq: 1 },
      { tMs: 33, scheduledMs: 33, seq: 3 },
    ],
    nominalFps: 60,
    speed,
    startedAtMs: 0,
    endedAtMs: endMs,
  };
}

interface CaseSpec {
  readonly id: string;
  readonly subject: CaseDef['subject'];
  readonly actionId: string;
  readonly facing?: CaseDef['view']['facing'];
  readonly timeline: CaseDef['timeline'];
  readonly sampleMode: 'fixed-phase' | 'continuous';
  readonly frames: number;
  readonly anchorSpace: Point['space'];
  readonly parameters: Record<string, unknown>;
  readonly assertions: CaseRunReport['assertions'];
  readonly autoVerdict: CaseRunReport['autoVerdict'];
  readonly finalVerdict: CaseRunReport['finalVerdict'];
  readonly blockedReason?: string;
  readonly notes?: readonly string[];
  readonly clips?: readonly number[];
  readonly detailFrame?: number;
  readonly events?: (frame: number, n: number) => readonly string[];
}

function buildCase(root: string, spec: CaseSpec): CaseRunReport {
  const caseKey = JSON.stringify({ id: spec.id, seed: 1 });
  const caseHash = sha256Hex(caseKey);
  const sink = new NodeFileCaptureSink(join(root, caseHash), { dpr: 1 });
  const frames: FrameSample[] = [];
  const phases = spec.timeline.phases;
  for (let i = 0; i < spec.frames; i++) {
    const frame = i;
    const tMs = spec.sampleMode === 'continuous' ? i * 16 : i * 32;
    const phase = phases !== undefined ? (frame === spec.frames - 1 && spec.timeline.seamCheck ? 1 : frame / phases) : undefined;
    const entry = sink.saveFrame({
      frame,
      tMs,
      ...(phase !== undefined ? { phase } : {}),
      renderSeq: 100 + i,
      png: solidPng(FRAME_W, FRAME_H, frameColor(frame)),
      width: FRAME_W,
      height: FRAME_H,
      viewport: { x: 0, y: 0, width: 640, height: 480, space: 'css-px' },
      ...(spec.detailFrame === frame
        ? { detail: { rect: { x: 8, y: 8, width: 16, height: 10, space: 'css-px' as const }, png: solidPng(32, 20, [250, 0, 0, 255]), scale: 2, label: 'paw' } }
        : {}),
    });
    const space = spec.anchorSpace;
    const root: Point = { x: frame * 2, y: 5 + (frame % 3), space: 'world' };
    const anchors = [
      { id: 'head', p: { x: 10 + frame, y: 6, space } as Point, ownerId: `${spec.subject.id}-body`, visible: true, zIndex: 2 },
      { id: 'tail', p: { x: 4 + frame, y: 20, space } as Point, ownerId: `${spec.subject.id}-body`, visible: true, zIndex: 1 },
      { id: 'paw_fl', p: { x: 9 + frame, y: 30, space } as Point, ownerId: `${spec.subject.id}-leg`, visible: true, zIndex: 3 },
      { id: 'grip', p: { x: 12 + frame, y: 18, space } as Point, ownerId: `${spec.subject.id}-hand`, visible: false, zIndex: 4 },
    ];
    frames.push({
      frame,
      tMs,
      ...(phase !== undefined ? { phase } : {}),
      ...(spec.sampleMode === 'continuous' ? { cycle: Math.floor(i / 8) } : {}),
      renderSeq: 100 + i,
      events: spec.events?.(frame, spec.frames) ?? [],
      anchors,
      root,
      trace: [...frames.map((f) => f.root!), root],
      plannedTrace: [{ x: 0, y: 5, space: 'world' }, { x: 20, y: 5, space: 'world' }, { x: 20, y: 9, space: 'world' }],
      state: {
        moving: frame < spec.frames - 1,
        ...(frame === 5 || frame === 6 ? { penetration: frame === 5 ? 0.2 : 0.05 } : {}), // 两帧才有分布可算
        ...(frame === 7 ? { blocked: true } : {}),
        ...(spec.sampleMode === 'continuous' ? { keyFrames: [0, Math.floor(spec.frames / 2), spec.frames - 1] } : {}),
      },
      ...(spec.sampleMode === 'continuous' ? { timing: { scheduledMs: i * 16, actualMs: i * 16 + (frame === 11 ? 40 : 0), droppedBefore: frame === 11 ? 2 : 0 } } : {}),
      artifactId: entry.id,
    });
  }
  if ((spec.clips ?? []).length > 0) {
    sink.beginClip('walk');
    for (const speed of spec.clips!) sink.endClip('walk', clipData(speed, spec.frames * 16));
  }
  return {
    caseKey,
    caseHash,
    caseDef: {
      id: spec.id,
      subject: spec.subject,
      actionId: spec.actionId,
      view: { id: 'side', facing: spec.facing, zoom: 1, dpr: 1 },
      timeline: spec.timeline,
      seed: 1,
      adapterId: 'adapter-test',
      dependencies: ['game-client/src/renderers/actor/pets.ts'],
      assertionIds: spec.assertions.map((a) => a.id),
      parameters: spec.parameters,
    },
    adapterId: 'adapter-test',
    adapterVersion: '1.0.0',
    frames,
    assertions: spec.assertions,
    artifacts: [...sink.artifacts],
    autoVerdict: spec.autoVerdict,
    finalVerdict: spec.finalVerdict,
    ...(spec.blockedReason ? { blockedReason: spec.blockedReason } : {}),
    durationMs: 12,
    sampleMode: spec.sampleMode,
    ...(spec.notes ? { notes: spec.notes } : {}),
    ...(spec.sampleMode === 'continuous' && frames.length > 0
      ? { frameTiming: { nominalFrameRate: 60, frameIntervalMs: 16.6667, scheduledFrames: frames.length, recordedFrames: frames.length, droppedFrameCount: 2, droppedFrames: [11], duplicateFrames: [], effectiveFrameRate: 58.2 } }
      : {}),
  };
}

const HOSTILE_ID = `x"><script>alert(1)</script>`;
const HOSTILE_SUBJECT = `..\\evil'`;
const PENDING = 'visual review pending: visual review pending: human or vision-capable agent sign-off is required';

/** 四种形态的 case：连续（可审阅）、固定相位（产品失败 + 敌意名字 + 采集时的局部放大）、未运行、固定相位待审阅 */
function makeRun(root: string, opts: { garbageClip?: boolean } = {}): { manifest: ReviewManifest; hashes: { continuous: string; fixed: string; notRun: string; door: string; bus: string } } {
  const continuous = buildCase(root, {
    id: 'cat-walk-left-cont',
    subject: { kind: 'animal', id: 'cat', geometryKey: 'cat-v1', profile: 'tabby' },
    actionId: 'walk',
    facing: 'left',
    timeline: { kind: 'cycle', cycles: 3, minFrames: 16, sampleMode: 'continuous', frameRate: 60, speeds: [1, 0.25], events: ['start', 'stop'] },
    sampleMode: 'continuous',
    frames: 20,
    anchorSpace: 'css-px',
    parameters: {
      connections: [{ parentAnchorId: 'head', childAnchorId: 'tail' }],
      overlayLayers: { paws: ['paw_fl'], grip: ['grip'] },
      bounds: { minX: -2, minY: -2, maxX: 50, maxY: 20 },
      obstacles: [{ x: 10, y: 6, radius: 3, id: 'ball' }],
    },
    events: (f, n) => (f === 0 ? ['start'] : f === 3 ? ['footstep'] : f === 7 ? ['blocked'] : f === n - 1 ? ['stop'] : []),
    assertions: [
      { id: 'D01_ConnectionCheck', verdict: 'PASS', metric: 'joint_gap', actual: 0.12, limit: 0.5, unit: 'svg', frameIds: [] },
      { id: 'D03_TrajectoryCheck', verdict: 'PASS', metric: 'trajectory_error', actual: 0.4, limit: 2, unit: 'world', frameIds: [] },
      { id: 'D04_CollisionCheck', verdict: 'PASS', metric: 'penetration', actual: 0.05, limit: 0.1, unit: 'world', frameIds: [] },
      { id: 'Runner_EventCoverage', verdict: 'PASS', metric: 'missing_events', actual: 0, limit: 0, unit: 'events', frameIds: [] },
      { id: 'D12_VisualReviewCheck', verdict: 'BLOCKED', frameIds: [], reason: 'visual review pending: human or vision-capable agent sign-off is required' },
    ],
    autoVerdict: 'PASS',
    finalVerdict: 'BLOCKED',
    blockedReason: PENDING,
    clips: [1, 0.25],
  });
  const fixed = buildCase(root, {
    id: HOSTILE_ID,
    subject: { kind: 'animal', id: HOSTILE_SUBJECT, geometryKey: 'cat-v1' },
    actionId: 'walk"onerror="x',
    facing: 'right',
    timeline: { kind: 'cycle', phases: 32, minFrames: 32, sampleMode: 'fixed-phase', seamCheck: true },
    sampleMode: 'fixed-phase',
    frames: 33,
    anchorSpace: 'world',
    parameters: {},
    assertions: [
      { id: 'D03_TrajectoryCheck', verdict: 'FAIL', metric: 'trajectory_error', actual: 3.2, limit: 2, unit: 'world', frameIds: [5, 9], reason: 'planned vs actual deviation 3.2 > 2' },
      { id: 'D09_OcclusionCheck', verdict: 'NA', frameIds: [], naReason: 'single-layer subject: no occlusion rules apply' },
      { id: 'D12_VisualReviewCheck', verdict: 'BLOCKED', frameIds: [], reason: 'visual review pending: human or vision-capable agent sign-off is required' },
    ],
    autoVerdict: 'FAIL',
    finalVerdict: 'FAIL',
    detailFrame: 5,
    notes: ['<img src=x onerror=alert(1)> is not allowed to render'],
    clips: opts.garbageClip ? [1] : undefined,
  });
  const notRun = buildCase(root, {
    id: 'dog-sit-up',
    subject: { kind: 'animal', id: 'dog', geometryKey: 'dog-v1' },
    actionId: 'sit',
    facing: 'up',
    timeline: { kind: 'transition', minFrames: 16, sampleMode: 'continuous' },
    sampleMode: 'continuous',
    frames: 0,
    anchorSpace: 'css-px',
    parameters: {},
    assertions: [{ id: 'D05_GroundContactCheck', verdict: 'BLOCKED', frameIds: [], reason: 'Adapter "adapter-test" does not support action "sit"' }],
    autoVerdict: 'BLOCKED',
    finalVerdict: 'BLOCKED',
    blockedReason: 'Adapter "adapter-test" does not support action "sit"',
  });
  const door = buildCase(root, {
    id: 'door-cycle-fixed',
    subject: { kind: 'environment', id: 'door', geometryKey: 'door-v1' },
    actionId: 'auto_door_cycle',
    timeline: { kind: 'transition', minFrames: 16, sampleMode: 'fixed-phase', events: ['open', 'close'], speeds: [1, 0.5] },
    sampleMode: 'fixed-phase',
    frames: 8,
    anchorSpace: 'device-px',
    clips: [1],
    parameters: {},
    events: (f, n) => (f === 1 ? ['open'] : f === n - 1 ? ['close'] : []),
    assertions: [
      { id: 'D04_CollisionCheck', verdict: 'PASS', metric: 'penetration', actual: 0, limit: 0.1, unit: 'world', frameIds: [] },
      { id: 'D12_VisualReviewCheck', verdict: 'BLOCKED', frameIds: [], reason: 'visual review pending: human or vision-capable agent sign-off is required' },
    ],
    autoVerdict: 'PASS',
    finalVerdict: 'BLOCKED',
    blockedReason: PENDING,
  });
  const bus = buildCase(root, {
    // 工具 / 环境阻塞：采到了帧，但 adapter 没有轨迹探针，D03 BLOCKED——和产品失败、未运行都不是一回事
    id: 'bus-turn-blocked',
    subject: { kind: 'environment', id: 'bus', geometryKey: 'bus-v1' },
    actionId: 'turn',
    facing: 'down',
    timeline: { kind: 'path', minFrames: 16, sampleMode: 'fixed-phase' },
    sampleMode: 'fixed-phase',
    frames: 4,
    anchorSpace: 'svg',
    parameters: {},
    assertions: [
      { id: 'D03_TrajectoryCheck', verdict: 'BLOCKED', frameIds: [], reason: 'Adapter "adapter-test" does not provide probe "trajectory"' },
      { id: 'D12_VisualReviewCheck', verdict: 'BLOCKED', frameIds: [], reason: 'visual review pending: human or vision-capable agent sign-off is required' },
    ],
    autoVerdict: 'BLOCKED',
    finalVerdict: 'BLOCKED',
    blockedReason: 'D03_TrajectoryCheck: Adapter "adapter-test" does not provide probe "trajectory"',
  });
  if (opts.garbageClip) {
    // 固定相位 case 的录像换成和 webm 毫无关系的字节，manifest 里的 size / sha 同步成新内容的（哈希对、但放不了）
    const video = fixed.artifacts.find((a) => a.kind === 'video')!;
    const garbage = garbageBytes();
    writeFileSync(join(root, fixed.caseHash, video.path), garbage);
    video.sizeBytes = garbage.byteLength;
    video.sha256 = sha256Hex(garbage);
  }
  const manifest: ReviewManifest = {
    protocolVersion: PROTOCOL_VERSION,
    policyVersion: POLICY_VERSION,
    runId: 'run-<script>alert(1)</script>',
    head: 'abc123',
    workspaceFingerprint: 'ws-fp',
    inputFingerprint: 'in-fp',
    generatedAt: '2026-12-15T08:00:00.000Z',
    cases: [continuous, fixed, notRun, door, bus],
  };
  writeRunManifest(root, manifest, { generatedAt: manifest.generatedAt });
  return { manifest, hashes: { continuous: continuous.caseHash, fixed: fixed.caseHash, notRun: notRun.caseHash, door: door.caseHash, bus: bus.caseHash } };
}

/** 从 HTML 里把每个 case 卡片的 data-* 属性解出来（值是转义过的，这里还原） */
function parseDatasets(html: string): Array<Record<string, string>> {
  const decode = (v: string): string => v.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const out: Array<Record<string, string>> = [];
  const re = /<section class="case-card"([^>]*)>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const ds: Record<string, string> = {};
    const attrRe = /data-([a-z]+)="([^"]*)"/g;
    let a: RegExpExecArray | null;
    while ((a = attrRe.exec(m[1]!))) ds[a[1]!] = decode(a[2]!);
    ds.id = /id="case-([0-9a-f]{64})"/.exec(m[1]!)?.[1] ?? '';
    out.push(ds);
  }
  return out;
}

function cardOf(html: string, hash: string): string {
  const start = html.indexOf(`id="case-${hash}"`);
  expect(start, `card ${hash}`).toBeGreaterThan(-1);
  const next = html.indexOf('<section class="case-card"', start + 10);
  return html.slice(start, next > 0 ? next : undefined);
}

function countColor(img: RasterImage, x: number, y: number, w: number, h: number, test: (p: [number, number, number, number]) => boolean): number {
  let n = 0;
  for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) if (test(samplePixel(img, xx, yy))) n += 1;
  return n;
}

describe('U60-08 report view: layout, offline references, lazy loading, registration', () => {
  it('writes index.html + per-case contact sheets / trajectory / details and registers them in a manifest that still reads back', () => {
    const root = tempDir('xw-dv-report-');
    const { hashes } = makeRun(root);
    const before = readRunManifest(root);
    const result = buildReportView(root, { generatedAt: '2026-12-15T09:00:00.000Z' });
    expect(existsSync(result.htmlPath)).toBe(true);
    expect(result.registered).toBe(true);
    expect(result.problems).toEqual([]);
    const html = readFileSync(result.htmlPath, 'utf8');
    expect(html.startsWith('<!doctype html>')).toBe(true);
    // 布局：<caseHash>/manifest.json、metrics.json、frames/000.png、contact-sheet[-n].png（16 帧 / 页）、trajectory.svg
    for (const hash of Object.values(hashes)) {
      expect(existsSync(join(root, hash, 'manifest.json'))).toBe(true);
      expect(existsSync(join(root, hash, 'metrics.json'))).toBe(true);
    }
    expect(existsSync(join(root, hashes.continuous, 'frames', '000.png'))).toBe(true);
    expect(existsSync(join(root, hashes.fixed, 'contact-sheet-1.png'))).toBe(true);
    expect(existsSync(join(root, hashes.fixed, 'contact-sheet-3.png'))).toBe(true);
    expect(existsSync(join(root, hashes.fixed, 'contact-sheet-4.png'))).toBe(false);
    expect(existsSync(join(root, hashes.continuous, 'contact-sheet.png'))).toBe(false);
    expect(existsSync(join(root, hashes.continuous, 'contact-sheet-2.png'))).toBe(true);
    expect(existsSync(join(root, hashes.door, 'contact-sheet.png'))).toBe(true);
    expect(existsSync(join(root, hashes.continuous, 'trajectory.svg'))).toBe(true);
    expect(existsSync(join(root, hashes.notRun, 'trajectory.svg'))).toBe(false);
    expect(existsSync(join(root, hashes.fixed, 'frames', '005.detail-paw.png'))).toBe(true);
    // 派生产物登记进证据合同：读回时全部重算哈希通过，计数 = 原始 + 联系表 + 轨迹 + 局部放大
    const after = readRunManifest(root);
    const added = result.views.reduce((n, v) => n + v.sheets.length + (v.trajectory ? 1 : 0) + v.derivedDetails.length, 0);
    expect(added).toBeGreaterThanOrEqual(10);
    expect(after.summary.totals.artifacts).toBe(before.summary.totals.artifacts + added);
    expect(after.verifiedArtifacts).toBe(before.verifiedArtifacts + added);
    const fixedAfter = after.manifest.cases.find((c) => c.caseHash === hashes.fixed)!;
    expect(fixedAfter.artifacts.filter((a) => a.kind === 'contact-sheet').map((a) => a.path)).toEqual([1, 2, 3].map((i) => `${hashes.fixed}/contact-sheet-${i}.png`));
    expect(fixedAfter.artifacts.find((a) => a.kind === 'trajectory')?.path).toBe(`${hashes.fixed}/trajectory.svg`);
    expect(fixedAfter.artifacts.filter((a) => a.kind === 'frame-detail' && a.label === DERIVED_DETAIL_LABEL)).toHaveLength(0);
    expect(after.manifest.generatedAt).toBe('2026-12-15T08:00:00.000Z');
    // 离线：没有外链、没有 base64、没有外链脚本 / 样式；所有 src / href 都是 run 内的相对路径或页内锚点
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toMatch(/data:[a-z]+\/[a-z]+;base64/i);
    expect(html).not.toContain('base64,');
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/<script[^>]*\ssrc=/i);
    const refs = [...html.matchAll(/\b(?:src|href)="([^"]*)"/g)].map((m) => m[1]!);
    expect(refs.length).toBeGreaterThan(20);
    for (const ref of refs) {
      expect(ref.startsWith('#') || /^[0-9a-f]{64}\//.test(ref), ref).toBe(true);
      expect(ref).not.toContain('..');
      expect(ref).not.toContain('\\');
    }
    // 懒加载：图片 loading="lazy"，录像 preload="none"，没有用静态图顶替录像的 poster
    expect(html.match(/<img /g)?.length ?? 0).toBeGreaterThan(0);
    // 检视器里的 <img> 只有选了帧才有 src（按需加载），其余带 src 的图一律 loading="lazy"
    expect(html.match(/<img (?![^>]*loading="lazy")[^>]*\ssrc=/g)).toBeNull();
    expect(html.match(/<video /g)?.length ?? 0).toBe(3);
    expect(html.match(/<video (?![^>]*preload="none")/g)).toBeNull();
    expect(html).not.toContain('poster=');
    // 幂等：同一份证据重建，三份 JSON 字节不变
    const jsonBefore = ['manifest.json', 'summary.json', 'metrics.json'].map((f) => readFileSync(join(root, f), 'utf8'));
    buildReportView(root, { generatedAt: '2026-12-15T09:30:00.000Z' });
    expect(['manifest.json', 'summary.json', 'metrics.json'].map((f) => readFileSync(join(root, f), 'utf8'))).toEqual(jsonBefore);
  });

  it('locates every frame from the HTML: index, timestamp and the original image path', () => {
    const root = tempDir('xw-dv-report-');
    const { manifest, hashes } = makeRun(root);
    const html = readFileSync(buildReportView(root).htmlPath, 'utf8');
    for (const c of manifest.cases) {
      const card = cardOf(html, c.caseHash);
      for (const f of c.frames) {
        const file = c.artifacts.find((a) => a.id === f.artifactId)!.path;
        expect(card).toContain(`data-frame="${f.frame}"`);
        expect(card).toContain(`data-tms="${f.tMs}"`);
        expect(card).toContain(`href="${c.caseHash}/${file}"`);
      }
      if (c.frames.length > 0) {
        // 帧索引：每一帧一条链接，不多不少
        const index = card.slice(card.indexOf('class="frame-index"'));
        const list = index.slice(0, index.indexOf('</ol>'));
        expect((list.match(/<li>/g) ?? []).length).toBe(c.frames.length);
      }
    }
    const datasets = parseDatasets(html);
    expect(datasets.map((d) => d.id).sort()).toEqual(Object.values(hashes).sort());
    // 联系表上的点击格也逐帧可定位（33 帧 = 33 格）
    const fixed = cardOf(html, hashes.fixed);
    const tiles = fixed.slice(fixed.indexOf('class="tiles"'), fixed.indexOf('class="inspector"'));
    expect((tiles.match(/class="tile /g) ?? []).length).toBe(33);
  });

  it('filters by subject / species / design / action / facing / mode / FAIL / BLOCKED with the same matcher the page script uses', () => {
    const root = tempDir('xw-dv-report-');
    const { manifest } = makeRun(root);
    const html = readFileSync(buildReportView(root).htmlPath, 'utf8');
    const datasets = parseDatasets(html);
    expect(datasets).toHaveLength(5);
    for (const f of CASE_FILTERS) expect(html).toContain(`id="filter-${f.key}"`);
    // 选项 = 这一趟实际出现过的值（没有 PASS / NA 就不列）
    expect(html).toContain('<select id="filter-verdict" data-filter="verdict"><option value="">全部</option><option value="FAIL">FAIL</option><option value="BLOCKED">BLOCKED</option></select>');
    for (const option of ['cat', 'dog', 'bus', 'animal', 'environment', 'cat-v1', 'dog-v1', 'door-v1', 'bus-v1', 'door', 'sit', 'turn', 'left', 'right', 'up', 'down', 'continuous', 'fixed-phase', 'product-fail', 'review-pending', 'tool-blocked', 'not-run']) {
      expect(html, option).toContain(`<option value="${option}">${option}</option>`);
    }
    expect(html).not.toContain('<option value="PASS">PASS</option>');
    expect(html).toContain('data-filter-verdict="FAIL"');
    expect(html).toContain('data-filter-verdict="BLOCKED"');
    // 页面脚本用的是同一个函数：源码原样嵌在 <script> 里
    expect(html).toContain(caseMatchesFilters.toString());
    // 逐个维度、逐个取值：命中集合 = 直接从 manifest 算出来的集合
    type C = ReviewManifest['cases'][number];
    const expectedFor = (predicate: (c: C) => boolean): string[] => manifest.cases.filter(predicate).map((c) => c.caseHash).sort();
    const checks: Array<[string, string, (c: C) => boolean]> = [
      ['subject', 'cat', (c) => c.caseDef.subject.id === 'cat'],
      ['subject', 'dog', (c) => c.caseDef.subject.id === 'dog'],
      ['subject', 'door', (c) => c.caseDef.subject.id === 'door'],
      ['species', 'animal', (c) => c.caseDef.subject.kind === 'animal'],
      ['species', 'environment', (c) => c.caseDef.subject.kind === 'environment'],
      ['design', 'cat-v1', (c) => c.caseDef.subject.geometryKey === 'cat-v1'],
      ['design', 'dog-v1', (c) => c.caseDef.subject.geometryKey === 'dog-v1'],
      ['action', 'walk', (c) => c.caseDef.actionId === 'walk'],
      ['action', 'sit', (c) => c.caseDef.actionId === 'sit'],
      ['action', 'turn', (c) => c.caseDef.actionId === 'turn'],
      ['facing', 'down', (c) => c.caseDef.view.facing === 'down'],
      ['facing', 'left', (c) => c.caseDef.view.facing === 'left'],
      ['facing', 'right', (c) => c.caseDef.view.facing === 'right'],
      ['facing', 'up', (c) => c.caseDef.view.facing === 'up'],
      ['facing', 'none', (c) => !c.caseDef.view.facing],
      ['mode', 'continuous', (c) => c.sampleMode === 'continuous'],
      ['mode', 'fixed-phase', (c) => c.sampleMode === 'fixed-phase'],
      ['verdict', 'FAIL', (c) => c.finalVerdict === 'FAIL'],
      ['verdict', 'BLOCKED', (c) => c.finalVerdict === 'BLOCKED'],
      ['class', 'product-fail', (c) => c.finalVerdict === 'FAIL'],
      ['class', 'review-pending', (c) => c.finalVerdict === 'BLOCKED' && c.autoVerdict === 'PASS'],
      ['class', 'not-run', (c) => c.frames.length === 0],
      ['class', 'tool-blocked', (c) => c.finalVerdict === 'BLOCKED' && c.autoVerdict === 'BLOCKED' && c.frames.length > 0],
    ];
    for (const [key, value, predicate] of checks) {
      const hits = datasets.filter((d) => caseMatchesFilters(d, { [key]: value })).map((d) => d.id).sort();
      expect(hits, `${key}=${value}`).toEqual(expectedFor(predicate));
      expect(hits.length, `${key}=${value}`).toBeGreaterThan(0);
    }
    // 卡片的 data-* 和 manifest 事实一致
    const byHash = new Map(manifest.cases.map((c) => [c.caseHash, c] as const));
    for (const d of datasets) {
      const c = byHash.get(d.id)!;
      expect(d.subject).toBe(c.caseDef.subject.id);
      expect(d.species).toBe(c.caseDef.subject.kind);
      expect(d.design).toBe(c.caseDef.subject.geometryKey);
      expect(d.action).toBe(c.caseDef.actionId);
      expect(d.facing).toBe(c.caseDef.view.facing ?? 'none');
      expect(d.mode).toBe(c.sampleMode ?? 'unspecified');
      expect(d.verdict).toBe(c.finalVerdict);
    }
    // 组合筛选是 AND；空筛选 = 全部；未知值 = 空
    const both = datasets.filter((d) => caseMatchesFilters(d, { species: 'animal', verdict: 'FAIL' }));
    expect(both).toHaveLength(1);
    expect(byHash.get(both[0]!.id)!.caseDef.subject.id).toBe(HOSTILE_SUBJECT);
    expect(byHash.get(both[0]!.id)!.caseDef.view.facing).toBe('right');
    expect(datasets.filter((d) => caseMatchesFilters(d, { species: 'animal', mode: 'continuous', verdict: 'BLOCKED' })).map((d) => d.id).sort()).toEqual(
      expectedFor((c) => c.caseDef.subject.kind === 'animal' && c.sampleMode === 'continuous' && c.finalVerdict === 'BLOCKED'),
    );
    expect(datasets.filter((d) => caseMatchesFilters(d, {}))).toHaveLength(5);
    expect(datasets.filter((d) => caseMatchesFilters(d, { subject: 'nobody' }))).toHaveLength(0);
  });

  it('escapes hostile names and never lets them become markup or paths', () => {
    const root = tempDir('xw-dv-report-');
    makeRun(root);
    const html = readFileSync(buildReportView(root).htmlPath, 'utf8');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain(escapeHtml(HOSTILE_ID));
    expect(html).toContain(escapeHtml('run-<script>alert(1)</script>'));
    expect(html).toContain(escapeHtml(HOSTILE_SUBJECT));
    // 属性值里的引号都被转义：不存在 data-action="walk"onerror="x" 这种断开的属性
    expect(html).not.toMatch(/data-action="walk"onerror/);
    expect(html).toContain('data-action="walk&quot;onerror=&quot;x"');
    // 数据岛里的 < > & 也转义：整份 HTML 里除了页面自己的标签，没有来自数据的标记
    const islands = [...html.matchAll(/<script type="application\/json" class="case-data">([^<]*)<\/script>/g)].map((m) => m[1]!);
    expect(islands).toHaveLength(4);
    for (const island of islands) expect(island).not.toMatch(/[<>&]/);
    expect(escapeJsonForScript('{"a":"</script>&\u2028"}')).toBe('{"a":"\\u003c/script\\u003e\\u0026\\u2028"}');
    // 转义后的 JSON 仍能原样解析回来（\u003c 这类转义是 JSON 自己的语法）
    const parsed = JSON.parse(islands[0]!) as { frames: Array<{ a: number[][] }> };
    expect(parsed.frames[0]!.a![0]!.length).toBe(6);
    expect(JSON.parse(escapeJsonForScript(JSON.stringify({ x: '<y>&\u2028' })))).toEqual({ x: '<y>&\u2028' });
  });

  it('marks an unreadable or missing clip as 录像不可播放 and never substitutes a still image', () => {
    const root = tempDir('xw-dv-report-');
    const { hashes } = makeRun(root, { garbageClip: true });
    const html = readFileSync(buildReportView(root).htmlPath, 'utf8');
    const fixed = cardOf(html, hashes.fixed);
    expect(fixed).toContain('录像不可播放');
    expect(fixed).toContain('文件不是 video/webm 容器（文件头不符）');
    expect(fixed).not.toContain('<video');
    expect(fixed).not.toMatch(/poster=/);
    // 能放的录像照常有原生 video，没有 poster，速度按钮指向它，慢放按倍率或派生文件
    const cont = cardOf(html, hashes.continuous);
    expect(cont.match(/<video /g)).toHaveLength(2);
    expect(cont).toContain('preload="none"');
    expect(cont).toContain('data-act="play" data-video="vid-');
    expect(cont).toContain('data-rate="1"');
    expect(cont.match(/>0\.25× 播放<\/button>/g)).toHaveLength(1);
    // 只声明没派生文件的慢放倍率 = 同一份录像按 playbackRate 慢放（door case：声明 1 / 0.5，只有 1× 文件）
    expect(cardOf(html, hashes.door)).toContain('data-rate="0.5"');
    expect(cont).toContain('跳到首个失败时刻');
    expect(cont).toContain('1× 播放');
    expect(cont).toContain('0.25× 播放');
    expect(cont).toContain('上一帧');
    expect(cont).toContain('下一帧');
    // 没录像的连续 case 明说是阻塞项
    expect(cardOf(html, hashes.notRun)).toContain('没有录像');
    // 缺文件 / 改图：单独一趟，证据不符 → 标记 + 两个哈希 + 不登记派生产物、manifest 不动
    const broken = tempDir('xw-dv-report-broken-');
    const b = makeRun(broken);
    const contCase = readRunManifest(broken).manifest.cases.find((c) => c.caseHash === b.hashes.continuous)!;
    const video = contCase.artifacts.find((a) => a.kind === 'video' && a.speed === 1)!;
    rmSync(join(broken, video.path)); // run 级 manifest 的产物路径已带 case 目录
    const tampered = solidPng(FRAME_W, FRAME_H, [1, 2, 3, 255]);
    const frameEntry = contCase.artifacts.find((a) => a.path.endsWith('003.png'))!;
    writeFileSync(join(broken, frameEntry.path), tampered);
    const manifestBefore = readFileSync(join(broken, 'manifest.json'), 'utf8');
    const result = buildReportView(broken);
    expect(result.registered).toBe(false);
    expect(result.problems).toHaveLength(2);
    const badHtml = readFileSync(result.htmlPath, 'utf8');
    expect(badHtml).toContain('证据不符：2 处原始产物和 manifest 对不上');
    expect(badHtml).toContain('录像不可播放');
    expect(badHtml).toContain(escapeHtml(`artifact "${video.id}" file is missing: ${video.path}`));
    expect(badHtml).toContain(`sha256 ${sha256Hex(tampered)} != manifest ${frameEntry.sha256}`);
    expect(badHtml).toContain(`size ${tampered.byteLength} != manifest ${frameEntry.sizeBytes}, sha256 ${sha256Hex(tampered)} != manifest ${frameEntry.sha256} (${frameEntry.path})`);
    // 被改过的那一帧不再当证据引用；缺的录像没有 <video>；其余帧的联系表仍可用来定位问题
    const badCard = cardOf(badHtml, b.hashes.continuous);
    expect(badCard).not.toContain(`src="${frameEntry.path}"`);
    expect(badCard).not.toContain(`src="${video.path}"`); // 缺的录像没有 video 元素，只留标记
    expect(badCard).toContain(`href="#case-${b.hashes.continuous}" data-frame="3"`);
    // 被改过的那一帧在数据岛里带问题说明（页面脚本选到它时显示「原图不可用」）
    const badIsland = JSON.parse(/<script type="application\/json" class="case-data">([^<]*)<\/script>/.exec(badCard)![1]!) as { frames: Array<{ f: number; problem: string | null; img: string | null }> };
    expect(badIsland.frames[3]!.img).toBeNull();
    expect(badIsland.frames[3]!.problem).toMatch(/sha256 [0-9a-f]{64} != manifest [0-9a-f]{64}/);
    expect(readFileSync(join(broken, 'manifest.json'), 'utf8')).toBe(manifestBefore);
    expect(existsSync(join(broken, b.hashes.continuous, 'contact-sheet-1.png'))).toBe(true);
  });

  it('builds contact sheets that decode back to the declared size with every frame in order and its label baked in', () => {
    const root = tempDir('xw-dv-report-');
    const { hashes } = makeRun(root);
    const result = buildReportView(root);
    const after = readRunManifest(root);
    for (const hash of Object.values(hashes)) {
      const c = after.manifest.cases.find((x) => x.caseHash === hash)!;
      const sheets = c.artifacts.filter((a) => a.kind === 'contact-sheet');
      const frames = c.frames.map((f) => f.frame);
      expect(sheets.map((a) => a.path)).toEqual(frames.length === 0 ? [] : sheets.map((_s, i) => `${hash}/${contactSheetFileName(i + 1, sheets.length)}`));
      expect(sheets.length).toBe(Math.ceil(frames.length / 16));
      const seen: number[] = [];
      sheets.forEach((sheet, i) => {
        const img = decodePng(readFileSync(join(root, sheet.path)));
        expect([img.width, img.height, img.channels]).toEqual([sheet.width, sheet.height, 4]);
        const page = result.views.find((v) => v.report.caseHash === hash)!.sheets[i]!;
        expect(page.tiles.length).toBeLessThanOrEqual(16);
        for (const tile of page.tiles) {
          seen.push(tile.frame);
          // 格子中心 = 这一帧的纯色（面积平均缩放不改变纯色）
          const [r, g, b] = samplePixel(img, tile.x + Math.floor(tile.width / 2), tile.y + Math.floor(tile.height / 2));
          const [er, eg, eb] = frameColor(tile.frame);
          expect(Math.abs(r - er) <= 1 && Math.abs(g - eg) <= 1 && Math.abs(b - eb) <= 1, `frame ${tile.frame}`).toBe(true);
          // 帧号 + 毫秒烤在缩略图左上角：标签区里有白像素
          expect(countColor(img, tile.x + 8, tile.y + 8, 60, 34, (p) => p[0] > 240 && p[1] > 240 && p[2] > 240)).toBeGreaterThan(10);
        }
      });
      expect(seen).toEqual(frames);
    }
  });

  it('draws planned and actual trajectories with start / end, collision / slide / contact markers and a world-unit ruler', () => {
    const root = tempDir('xw-dv-report-');
    const { manifest, hashes } = makeRun(root);
    buildReportView(root);
    const svg = readFileSync(join(root, hashes.continuous, 'trajectory.svg'), 'utf8');
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(svg).toContain('class="planned"');
    expect(svg).toContain('stroke-dasharray');
    expect(svg).toContain('class="actual"');
    expect(svg).toContain('class="start"');
    expect(svg).toContain('class="end"');
    expect(svg).toContain('marker-collision'); // frame 5: penetration 0.2
    expect(svg).toContain('marker-slide'); // frame 7: blocked && moving
    expect(svg).toContain('marker-contact'); // frame 3: footstep
    expect(svg).toContain('marker-event'); // start / stop
    expect(svg).toContain('marker-dropped'); // frame 11: droppedBefore 2
    expect(svg).toContain('class="ruler"');
    expect(svg).toContain('标尺');
    expect(svg).toContain('world');
    expect(svg).toContain('class="bounds"');
    expect(svg).toContain('class="obstacle"');
    expect(svg).not.toMatch(/https?:\/\/(?!www\.w3\.org)/);
    // HTML 里按相对路径引用轨迹图，图例里列出了出现的标记种类
    const html = readFileSync(join(root, 'index.html'), 'utf8');
    expect(html).toContain(`src="${hashes.continuous}/trajectory.svg"`);
    expect(html).toContain('碰撞（penetration &gt; 0）');
    // 混空间直接拒绝；空轨迹返回原因而不是造一张图
    const c = manifest.cases[0]!;
    const mixed = trajectoryFromFrames([{ ...c.frames[0]!, root: { x: 1, y: 1, space: 'svg' } }, { ...c.frames[1]!, root: { x: 2, y: 2, space: 'world' } }]);
    expect(mixed.actual).toEqual([]);
    expect(mixed.notes.join(' ')).toMatch(/mixes coordinate spaces/);
    expect(() => buildTrajectorySvg({ actual: [{ x: 1, y: 1, space: 'svg' }], planned: [{ x: 1, y: 1, space: 'world' }] })).toThrow(/refusing to plot mixed units/);
    expect(() => buildTrajectorySvg({ actual: [] })).toThrow(/no points/);
    expect(niceStep(0.33)).toBe(0.5);
    expect(niceStep(0.09)).toBeCloseTo(0.1, 10);
    expect(niceStep(8)).toBe(10);
    expect(niceStep(37)).toBe(50);
    expect(niceStep(1)).toBe(1);
  });

  it('lists what is NOT covered, per subject / geometry / action / facing / mode', () => {
    const root = tempDir('xw-dv-report-');
    const { manifest } = makeRun(root);
    const coverage = computeCoverage(manifest.cases, [{ subject: 'cat', facing: 'down' }]);
    const cat = coverage.subjects.find((s) => s.subject === 'cat')!;
    // cat：款式 cat-v1 × 动作 walk × 同类别方向 {left,right,up} × 模式 {continuous,fixed-phase} − 已有 1 个 = 5 个未覆盖
    expect(cat.present).toHaveLength(1);
    expect(cat.covered).toBe(1);
    expect(cat.uncovered).toHaveLength(5);
    expect(cat.uncovered).toContainEqual({ subject: 'cat', geometry: 'cat-v1', action: 'walk', facing: 'up', mode: 'continuous' });
    expect(cat.uncovered).toContainEqual({ subject: 'cat', geometry: 'cat-v1', action: 'walk', facing: 'right', mode: 'continuous' });
    expect(cat.uncovered.some((u) => u.facing === 'left' && u.mode === 'continuous')).toBe(false);
    const hostile = coverage.subjects.find((s) => s.subject === HOSTILE_SUBJECT)!;
    expect(hostile.covered).toBe(1);
    expect(hostile.uncovered).toHaveLength(5);
    const dog = coverage.subjects.find((s) => s.subject === 'dog')!;
    expect(dog.uncovered.map((u) => `${u.facing}/${u.mode}`).sort()).toEqual(['left/continuous', 'left/fixed-phase', 'right/continuous', 'right/fixed-phase', 'up/fixed-phase']);
    expect(coverage.byDimension).toEqual({ kinds: ['animal', 'environment'], designs: ['bus-v1', 'cat-v1', 'dog-v1', 'door-v1'], actions: ['auto_door_cycle', 'sit', 'turn', 'walk', 'walk"onerror="x'], facings: ['down', 'left', 'none', 'right', 'up'], modes: ['continuous', 'fixed-phase'] });
    // environment 类别出现过 none / down 两个方向：door 和 bus 各缺 1 个组合
    expect(coverage.subjects.find((s) => s.subject === 'door')!.uncovered).toEqual([{ subject: 'door', geometry: 'door-v1', action: 'auto_door_cycle', facing: 'down', mode: 'fixed-phase' }]);
    expect(coverage.subjects.find((s) => s.subject === 'bus')!.uncovered).toEqual([]);
    expect(coverage.missingExpected).toEqual([{ subject: 'cat', geometry: '*', action: '*', facing: 'down', mode: '*' }]);
    const result = buildReportView(root, { expectedCoverage: [{ subject: 'cat', facing: 'down' }] });
    expect(result.coverage.uncoveredTotal).toBe(coverage.uncoveredTotal);
    const html = readFileSync(result.htmlPath, 'utf8');
    expect(html).toContain('未覆盖');
    expect(html).toContain('cat-v1 · walk · up · continuous');
    expect(html).toContain('声明的期望矩阵里缺：cat / * / * / down / *');
    expect(html).toMatch(/<td>cat<\/td><td>animal<\/td><td>1<\/td><td>0 \/ 0 \/ 1 \/ 0<\/td>/);
  });

  it('keeps the fifteen checks, thresholds, failed frames, event order and the product / tool / NA / not-run distinction visible', () => {
    const root = tempDir('xw-dv-report-');
    const { hashes } = makeRun(root);
    const result = buildReportView(root);
    const html = readFileSync(result.htmlPath, 'utf8');
    const fixed = cardOf(html, hashes.fixed);
    for (const id of ['D01_ConnectionCheck', 'D02_AttachmentCheck', 'D03_TrajectoryCheck', 'D04_CollisionCheck', 'D05_GroundContactCheck', 'D06_BoneLengthCheck', 'D07_MotionContinuityCheck', 'D08_CycleSeamCheck', 'D09_OcclusionCheck', 'D10_SpeedSyncCheck', 'D11_StateTransitionCheck', 'D12_VisualReviewCheck', 'D13_GarmentAttachmentCheck', 'D14_CoordinationCheck', 'D15_SupportWindowsCheck']) {
      expect(fixed, id).toContain(`<code>${id}</code>`);
    }
    expect(fixed).toContain('未运行');
    expect(fixed).toContain('CaseDef.assertionIds 没有要求这一项');
    // 十五类检测器表（D01–D12 + D13–D15）：这一张卡跑了 3 类，另外 12 类如实写「未运行」
    expect(fixed).toContain('十五类检查');
    expect(fixed).toContain('运行了 3 类：PASS 0 · FAIL 1 · BLOCKED 1 · NA 1 · 未运行 12');
    expect(fixed).toContain('trajectory_error');
    expect(fixed).toContain('<td>3.2</td><td>2</td><td>world</td>');
    expect((fixed.match(/class="chip chip-fail" href="[^"]*" data-frame="/g) ?? []).length).toBe(2);
    expect(fixed).toContain('真实 N/A（single-layer subject: no occlusion rules apply）');
    expect(fixed).toContain('产品失败：自动断言 FAIL 或视觉审阅 FAIL');
    expect(fixed).not.toContain('事件顺序'); // 没有事件就没有这一节
    const notRun = cardOf(html, hashes.notRun);
    expect(notRun).toContain('未运行：没有帧');
    expect(notRun).toContain('签不了 PASS');
    const bus = cardOf(html, hashes.bus);
    expect(bus).toContain('工具 / 环境阻塞：不能当作通过');
    expect(bus).not.toContain('未运行：没有帧');
    expect(bus).toContain('D03_TrajectoryCheck: Adapter &quot;adapter-test&quot; does not provide probe &quot;trajectory&quot;');
    expect(bus).toContain('锚点在 svg 空间：报告里没有相机 / viewBox 变换，不能对齐到截图');
    expect(notRun).not.toContain('class="inspector"');
    const cont = cardOf(html, hashes.continuous);
    expect(cont).toContain('等待实际视觉审阅：自动通过，还没人看');
    expect(cont).toContain('指标分布（min / p50 / p95 / max）');
    expect(cont).toContain('state.penetration');
    expect(cont).toMatch(/<td>state\.penetration<\/td><td>0\.05<\/td><td>0\.125<\/td><td>0\.19\d<\/td><td>0\.2<\/td>/);
    expect(cont).toContain('root 每帧位移');
    expect(cont).toContain('事件顺序（4 帧）');
    expect(cont).toContain('is-required');
    expect(cont).toContain('时间轴要求的事件全部观察到：start, stop');
    expect(cont).toContain(`--case ${hashes.continuous} --verdict PASS --reviewer &quot;&lt;name&gt;&quot; --kind human --frames all --speeds 1,0.25`);
    expect(cont).toContain('骨骼（parameters.connections）');
    expect(cont).toContain('握点（overlayLayers.grip）');
    expect(cont).toContain('附着（overlayLayers.attachment） <span class="muted">（未声明）</span>');
    expect(cont).toContain('遮挡（visible / zIndex）');
    expect(cont).not.toContain('锚点在 world 空间');
    expect(fixed).toContain('锚点在 world 空间：报告里没有相机 / viewBox 变换，不能对齐到截图');
    // overlay 是独立图层：原图 <img> 和 <svg class="overlay"> 并列，原图没有 filter / opacity 之类改动
    expect(cont).toContain('<img class="frame-img" alt="" hidden>');
    expect(cont).toContain('<svg class="overlay" viewBox="0 0 64 40"');
    // 关键帧派生的局部放大挨着原图：数据岛里带 detail-zoom 路径，非关键帧没有
    const island = JSON.parse(/<script type="application\/json" class="case-data">([^<]*)<\/script>/.exec(cont)![1]!) as { align: string; frames: Array<{ d: Array<[string, string, number, string | null]>; a: number[][]; problem: string | null }> };
    expect(island.align).toBe('device-px');
    expect(island.frames[0]!.d.some((d) => d[1]!.includes(`.detail-${DERIVED_DETAIL_LABEL}.png`) && d[2] === 3)).toBe(true);
    expect(island.frames[1]!.d.some((d) => d[1]!.includes('.detail-zoom.png'))).toBe(false);
    expect(island.frames[0]!.a![0]!.slice(0, 3)).toEqual(['head', 10, 6]);
    const contView = result.views.find((v) => v.report.caseHash === hashes.continuous)!;
    expect(contView.derivedDetails.length).toBe(5);
    expect(contView.derivedDetails.length).toBeLessThanOrEqual(MAX_DERIVED_DETAILS);
    expect(contView.derivedDetails[0]!.detailRect).toEqual({ x: 0, y: 0, width: 36, height: 40, space: 'device-px' });
    expect(contView.derivedDetails[0]!.scale).toBe(3);
    expect(existsSync(join(root, hashes.continuous, contView.derivedDetails[0]!.path))).toBe(true);
    const zoom = decodePng(readFileSync(join(root, hashes.continuous, contView.derivedDetails[0]!.path)));
    expect([zoom.width, zoom.height]).toEqual([108, 120]);
    expect(samplePixel(zoom, 0, 0)).toEqual(frameColor(0)); // 最近邻整数倍：像素原样复制
    expect(samplePixel(zoom, 107, 119)).toEqual(frameColor(0));
    // 采集时的局部放大也挨着原图显示（frame 5 的 paw ×2）
    expect(cardOf(html, hashes.fixed)).toContain('005.detail-paw.png');
  });
});

describe('U60-07 review records through the TypeScript side (same logic as the command)', () => {
  function signed(overrides: Partial<ReviewRecord> = {}): ReviewRecord {
    return { reviewer: 'tester', reviewedAt: '2026-12-15T10:00:00.000Z', verdict: 'PASS', observedFrames: Array.from({ length: 20 }, (_, i) => i), observedClips: ['walk'], observedSpeeds: [1, 0.25], reviewerKind: 'human', inputFingerprint: 'in-fp', ...overrides };
  }

  it('applies a PASS review exactly like the command: D12 PASS, finalVerdict PASS, review state signed-pass', () => {
    const root = tempDir('xw-dv-report-');
    const { manifest, hashes } = makeRun(root);
    const c = manifest.cases.find((x) => x.caseHash === hashes.continuous)!;
    expect(reviewStateOf(c)).toBe('pending');
    expect(reviewStateOf(manifest.cases.find((x) => x.caseHash === hashes.notRun)!)).toBe('not-reviewable');
    expect(validateReview(c, signed()).ok).toBe(true);
    const applied = applyReview(c, signed());
    expect(applied.finalVerdict).toBe('PASS');
    expect(applied.assertions.find((a) => a.id === 'D12_VisualReviewCheck')?.verdict).toBe('PASS');
    expect(applied.blockedReason).toBeUndefined();
    expect(applied.autoVerdict).toBe('PASS');
    expect(applied.assertions.find((a) => a.id === 'D03_TrajectoryCheck')).toBe(c.assertions.find((a) => a.id === 'D03_TrajectoryCheck'));
    expect(reviewStateOf(applied)).toBe('signed-pass');
    // 指纹不对 → 拒绝
    expect(validateReview(c, signed({ inputFingerprint: 'other' }), { inputFingerprint: 'in-fp' }).problems[0]!.code).toBe('fingerprint');
    // 覆盖不全 → 拒绝，文案和命令一致
    const partial = validateReview(c, signed({ observedFrames: [0, 1, 2] }));
    expect(partial.ok).toBe(false);
    expect(partial.problems[0]!.code).toBe('coverage');
    expect(partial.problems[0]!.message).toBe(`PASS review of continuous case ${hashes.continuous} must observe the key frames: 1 of 3 observed (missing 10, 19)`);
    expect(reviewCoverage(c)).toEqual({ continuous: true, frames: Array.from({ length: 20 }, (_, i) => i), keyFrames: [0, 10, 19] });
    // 倍率没声明 / 没看全
    expect(validateReview(c, signed({ observedSpeeds: [1, 0.5] })).problems.map((p) => p.code)).toEqual(['speed', 'speed', 'clip']);
    // FAIL 不需要看全，但要点名缺陷
    expect(validateReview(c, signed({ verdict: 'FAIL', observedFrames: [5], observedSpeeds: [1] })).problems[0]!.message).toBe('a FAIL review must name the defect frames (--defect-frames) or describe the defect (--notes)');
    expect(validateReview(c, signed({ verdict: 'FAIL', observedFrames: [5], observedSpeeds: [1], defectFrames: [5] })).ok).toBe(true);
    // 自动结论不是 PASS 的 case 签不了 PASS
    const notRun = manifest.cases.find((x) => x.caseHash === hashes.notRun)!;
    expect(validateReview(notRun, { ...signed(), observedFrames: [] }).problems.map((p) => p.code)).toContain('auto-verdict');
    expect(suggestReviewCommand(root, c)).toBe(`npm run visual:review -- --report "${root}" --case ${hashes.continuous} --verdict PASS --reviewer "<name>" --kind human --frames all --speeds 1,0.25`);
  });
});

describe('PNG codec: round trip and explicit rejection', () => {
  it('round-trips RGB and RGBA and does lossless crop / upscale / area downscale', () => {
    const rgba = createImage(7, 5, [10, 20, 30, 255]);
    rgba.data.set([1, 2, 3, 4, 250, 249, 248, 0], 9 * 4);
    const back = decodePng(encodePng(rgba));
    expect([back.width, back.height, back.channels]).toEqual([7, 5, 4]);
    expect([...back.data]).toEqual([...rgba.data]);
    const rgb: RasterImage = { width: 3, height: 2, channels: 3, data: Uint8Array.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 1, 2, 3, 4, 5, 6, 7, 8, 9]) };
    const rgbBack = decodePng(encodePng(rgb));
    expect(rgbBack.channels).toBe(3);
    expect([...rgbBack.data]).toEqual([...rgb.data]);
    const crop = cropImage(rgbBack, 1, 0, 2, 2);
    expect([crop.width, crop.height, crop.channels]).toEqual([2, 2, 3]);
    expect([...crop.data]).toEqual([0, 255, 0, 0, 0, 255, 4, 5, 6, 7, 8, 9]);
    const up = upscaleNearest(crop, 3);
    expect([up.width, up.height]).toEqual([6, 6]);
    expect([...up.data.slice(0, 12)]).toEqual([0, 255, 0, 0, 255, 0, 0, 255, 0, 0, 0, 255]);
    const small = downscaleArea({ width: 2, height: 2, channels: 4, data: Uint8Array.from([0, 0, 0, 255, 100, 100, 100, 255, 200, 200, 200, 255, 50, 50, 50, 255]) }, 1, 1);
    expect([...small.data]).toEqual([88, 88, 88, 255]);
    expect(samplePixel(rgbBack, 2, 1)).toEqual([7, 8, 9, 255]);
    expect(() => samplePixel(rgbBack, 3, 0)).toThrow(RangeError);
    expect(() => upscaleNearest(crop, 0)).toThrow(RangeError);
    expect(() => upscaleNearest(crop, 1.5)).toThrow(RangeError);
    expect(() => cropImage(rgbBack, 2, 0, 2, 2)).toThrow(RangeError);
    expect(() => downscaleArea(rgbBack, 4, 2)).toThrow(RangeError);
    expect(() => encodePng({ width: 3, height: 2, channels: 3, data: new Uint8Array(3) })).toThrow(RangeError);
  });

  it('rejects everything that is not an 8-bit RGB / RGBA non-interlaced PNG, with the reason', () => {
    const good = encodePng(createImage(4, 3, [9, 9, 9, 255]));
    const patched = (offset: number, value: number): Uint8Array => {
      const bytes = Uint8Array.from(good);
      bytes[offset] = value;
      new DataView(bytes.buffer).setUint32(29, crc32(bytes.subarray(12, 29)));
      return bytes;
    };
    const expectPngError = (fn: () => unknown, code: string, message: RegExp): void => {
      try {
        fn();
        throw new Error('expected PngError');
      } catch (err) {
        expect(err).toBeInstanceOf(PngError);
        expect((err as PngError).code).toBe(code);
        expect((err as Error).message).toMatch(message);
      }
    };
    expectPngError(() => decodePng(Uint8Array.of(1, 2, 3)), 'not-png', /not a PNG/);
    expectPngError(() => decodePng(Uint8Array.from(good.slice(0, good.length - 12))), 'truncated', /IEND chunk is missing/);
    expectPngError(() => decodePng(patched(24, 16)), 'unsupported', /16-bit PNG is not supported/);
    expectPngError(() => decodePng(patched(25, 3)), 'unsupported', /palette \(color type 3\) is not supported/);
    expectPngError(() => decodePng(patched(25, 0)), 'unsupported', /grayscale \(color type 0\) is not supported/);
    expectPngError(() => decodePng(patched(25, 4)), 'unsupported', /grayscale \+ alpha \(color type 4\)/);
    expectPngError(() => decodePng(patched(28, 1)), 'unsupported', /interlaced PNG/);
    expectPngError(() => decodePng(patched(25, 99)), 'unsupported', /unknown color type 99/);
    const bad = Uint8Array.from(good);
    bad[45] = bad[45]! ^ 0xff;
    expectPngError(() => decodePng(bad), 'corrupt', /CRC mismatch/);
    // IDAT 能解压但像素不够一行行凑满 = 截断；解不开 = 损坏
    const chunk = (type: string, data: Uint8Array): Uint8Array => {
      const out = new Uint8Array(data.length + 12);
      new DataView(out.buffer).setUint32(0, data.length);
      out.set(Uint8Array.from(type, (c) => c.charCodeAt(0)), 4);
      out.set(data, 8);
      new DataView(out.buffer).setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
      return out;
    };
    const ihdr = new Uint8Array(13);
    new DataView(ihdr.buffer).setUint32(0, 4);
    new DataView(ihdr.buffer).setUint32(4, 3);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const withIdat = (idat: Uint8Array): Uint8Array => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...chunk('IHDR', ihdr), ...chunk('IDAT', idat), ...chunk('IEND', new Uint8Array(0))]);
    expectPngError(() => decodePng(withIdat(deflateSync(new Uint8Array(3)))), 'truncated', /pixel data is 3 bytes, expected 51/);
    expectPngError(() => decodePng(withIdat(new Uint8Array([1, 2, 3, 4, 5]))), 'corrupt', /IDAT does not inflate/);
    const extra = Uint8Array.from(withIdat(deflateSync(new Uint8Array(60))));
    expectPngError(() => decodePng(extra), 'corrupt', /extra data after the last scanline/);
    void extra;
  });
});

describe('contact sheet builder and the legacy in-memory report', () => {
  it('paginates, labels tiles and keeps undecodable frames as marked placeholders', () => {
    const frames = Array.from({ length: 33 }, (_, i) => ({ frame: i, tMs: i * 16, png: solidPng(32, 20, frameColor(i)), failed: i === 4, timingAnomaly: i === 9, key: i === 2 }));
    const withBroken = frames.map((f, i) => (i === 7 ? { ...f, png: Uint8Array.of(1, 2, 3) } : { ...f, png: (() => f.png) as unknown as Uint8Array }));
    const sheets = buildContactSheets(withBroken, { perPage: 16, thumbWidth: 64, title: 'cat' });
    expect(sheets.pages).toHaveLength(3);
    expect(sheets.decoded).toBe(32);
    expect(sheets.failed).toBe(1);
    expect(sheets.pages.map((p) => p.tiles.map((t) => t.frame))).toEqual([Array.from({ length: 16 }, (_, i) => i), Array.from({ length: 16 }, (_, i) => 16 + i), [32]]);
    expect(sheets.pages[0]!.tiles[7]!.ok).toBe(false);
    expect(sheets.pages[0]!.tiles[7]!.error).toMatch(/frame 7: not a PNG/);
    expect(sheets.pages[0]!.tiles[4]!.failed).toBe(true);
    expect(sheets.pages[0]!.tiles[9]!.timingAnomaly).toBe(true);
    expect(sheets.pages[0]!.tiles[2]!.key).toBe(true);
    const img = decodePng(sheets.pages[0]!.png);
    expect([img.width, img.height]).toEqual([sheets.pages[0]!.width, sheets.pages[0]!.height]);
    expect(sheets.pages[0]!.tiles[0]!.x).toBe(12);
    expect(samplePixel(img, sheets.pages[0]!.tiles[7]!.x + 30, sheets.pages[0]!.tiles[7]!.y + 3)[0]).toBeGreaterThan(40); // 标签上方那一条是斜纹占位，不是纯黑
    expect(samplePixel(img, sheets.pages[0]!.tiles[7]!.x + 30, sheets.pages[0]!.tiles[7]!.y + 3)[3]).toBe(255); // 合成后画布保持不透明
    expect(contactSheetFileName(1, 1)).toBe('contact-sheet.png');
    expect(contactSheetFileName(2, 3)).toBe('contact-sheet-2.png');
    expect(() => buildContactSheets(frames, { perPage: 12 as 8 })).toThrow(RangeError);
    expect(() => buildContactSheets(frames, { thumbWidth: 1 })).toThrow(RangeError);
    expect(formatMs(250.4)).toBe('250MS');
    expect(formatMs(1250)).toBe('1.25S');
    expect(formatMs(2000)).toBe('2S');
    expect(drawText(createImage(40, 10), '#12', 0, 0, 1, [255, 255, 255, 255])).toBe(17);
    expect(buildContactSheets([]).pages).toEqual([]);
  });

  it('renders the legacy in-memory report with filters and escaping but without evidence', () => {
    const root = tempDir('xw-dv-report-');
    const { manifest } = makeRun(root);
    const html = buildOfflineHtmlReport(manifest);
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain(escapeHtml('run-<script>alert(1)</script>'));
    expect(html).toContain('filter-subject');
    expect(html).toContain('filter-verdict');
    expect(html).toContain('BLOCKED');
    expect(html).toContain('没有产物目录的内存视图');
    expect(html).not.toMatch(/<img[^>]*\ssrc=/);
    expect(html).not.toContain('<video');
    expect(html).not.toContain('src="');
    expect(parseDatasets(html)).toHaveLength(5);
  });
});

describe('4.3 分阶段验收口径：采集 / 几何 / 像素分层 / 视觉审阅 / 最终', () => {
  const stageCase: CaseDef = {
    id: 'stage-case',
    subject: { kind: 'human', id: 'player', geometryKey: 'stage-g' },
    actionId: 'walk',
    view: { id: 'stage-view', facing: 'down', zoom: 1 },
    timeline: { kind: 'cycle', phases: 8, minFrames: 9, seamCheck: true },
    seed: 7,
    adapterId: 'stage-adapter',
    dependencies: [],
    assertionIds: [],
    parameters: {},
  };
  const frame: FrameSample = { frame: 0, tMs: 0, phase: 0, cycle: 0, events: [], anchors: [], state: {}, artifactId: 'f0' };
  const signed = { reviewer: 'vision-reviewer', reviewedAt: '2026-12-16T00:00:00.000Z', verdict: 'PASS' as const, observedFrames: [0], observedClips: [] };
  const assertion = (id: string, verdict: 'PASS' | 'FAIL' | 'BLOCKED' | 'NA', reason?: string) => ({ id, verdict, frameIds: [0], ...(reason ? { reason } : {}) });
  const report = (over: Partial<CaseRunReport>): CaseRunReport => ({
    caseKey: 'stage-key',
    caseHash: sha256Hex('stage-key'),
    caseDef: stageCase,
    adapterId: 'stage-adapter',
    adapterVersion: '1.0.0',
    frames: [frame],
    assertions: [],
    artifacts: [],
    autoVerdict: 'PASS',
    finalVerdict: 'BLOCKED',
    durationMs: 1,
    ...over,
  });

  it('全通过且审阅签收：五段分别给出结论，最终 PASS 需要视觉审阅 PASS + 像素分层 PASS', () => {
    const r = report({
      assertions: [
        assertion('D07_MotionContinuityCheck', 'PASS'),
        assertion('D09_OcclusionCheck', 'PASS', 'PASS on DOM order plus pixel evidence (4/4 checks)'),
        assertion('D12_VisualReviewCheck', 'PASS', 'signed off'),
      ],
      review: signed,
      autoVerdict: 'PASS',
      finalVerdict: 'PASS',
    });
    const stages = computeCaseStages(r);
    expect(stages.capture).toMatchObject({ verdict: 'PASS' });
    expect(stages.geometry.verdict).toBe('PASS');
    expect(stages.geometry.reason).toContain('D07_MotionContinuityCheck');
    expect(stages.pixelLayers.verdict).toBe('PASS');
    expect(stages.pixelLayers.reason).toContain('pixel evidence');
    expect(stages.visualReview.verdict).toBe('PASS');
    expect(stages.final.verdict).toBe('PASS');
  });

  it('没有声明像素分层检测器的 case：pixelLayers = NA，不冒充通过也不阻塞最终结论', () => {
    const r = report({
      assertions: [assertion('D07_MotionContinuityCheck', 'PASS'), assertion('D12_VisualReviewCheck', 'PASS')],
      review: signed,
      autoVerdict: 'PASS',
      finalVerdict: 'PASS',
    });
    const stages = computeCaseStages(r);
    expect(stages.pixelLayers.verdict).toBe('NA');
    expect(stages.pixelLayers.reason).toContain('no pixel / layer detector');
    expect(stages.final.verdict).toBe('PASS');
    expect(classifyCase(r)).toBe('pass');
  });

  it('几何检测器 FAIL（如 D02 附着）：geometry FAIL、final FAIL，测试工具采集成功不能掩盖产品缺陷', () => {
    const r = report({
      assertions: [
        assertion('D02_AttachmentCheck', 'FAIL', 'Attachment gap 3 exceeded limit 1.5'),
        assertion('D12_VisualReviewCheck', 'BLOCKED', 'visual review pending'),
      ],
      autoVerdict: 'FAIL',
      finalVerdict: 'FAIL',
    });
    const stages = computeCaseStages(r);
    expect(stages.capture.verdict).toBe('PASS');
    expect(stages.geometry.verdict).toBe('FAIL');
    expect(stages.geometry.reason).toContain('D02_AttachmentCheck');
    expect(stages.final.verdict).toBe('FAIL');
    expect(classifyCase(r)).toBe('product-fail');
  });

  it('像素分层检测器 FAIL（D09 遮挡）：pixelLayers FAIL、final FAIL，和几何通过分开报告', () => {
    const r = report({
      assertions: [
        assertion('D07_MotionContinuityCheck', 'PASS'),
        assertion('D09_OcclusionCheck', 'FAIL', 'front paints below back'),
        assertion('D12_VisualReviewCheck', 'BLOCKED', 'visual review pending'),
      ],
      autoVerdict: 'FAIL',
      finalVerdict: 'FAIL',
    });
    const stages = computeCaseStages(r);
    expect(stages.geometry.verdict).toBe('PASS');
    expect(stages.pixelLayers.verdict).toBe('FAIL');
    expect(stages.pixelLayers.reason).toContain('D09_OcclusionCheck');
    expect(stages.final.verdict).toBe('FAIL');
  });

  it('自动 PASS 但 D12 未签收：geometry PASS / visualReview BLOCKED / final BLOCKED', () => {
    const r = report({
      assertions: [
        assertion('D02_AttachmentCheck', 'PASS'),
        assertion('D12_VisualReviewCheck', 'BLOCKED', 'visual review pending'),
      ],
      autoVerdict: 'PASS',
      finalVerdict: 'BLOCKED',
      blockedReason: 'visual review pending: no review record',
    });
    const stages = computeCaseStages(r);
    expect(stages.capture.verdict).toBe('PASS');
    expect(stages.geometry.verdict).toBe('PASS');
    expect(stages.visualReview.verdict).toBe('BLOCKED');
    expect(stages.final.verdict).toBe('BLOCKED');
    expect(stages.final.reason).toContain('visual review pending');
    expect(classifyCase(r)).toBe('review-pending');
  });

  it('伪造最终 PASS：D12 BLOCKED / 断言 FAIL 时 computeCaseStages 不给 PASS，readRunManifest 拒绝', () => {
    const forged = report({
      assertions: [
        assertion('D07_MotionContinuityCheck', 'PASS'),
        assertion('D12_VisualReviewCheck', 'BLOCKED', 'visual review pending'),
      ],
      autoVerdict: 'PASS',
      finalVerdict: 'PASS',
    });
    const stages = computeCaseStages(forged);
    expect(stages.visualReview.verdict).toBe('BLOCKED');
    expect(stages.final.verdict).toBe('BLOCKED');
    expect(stages.final.reason).toContain('final PASS is not allowed');

    const forgedFail = report({ assertions: [assertion('D02_AttachmentCheck', 'FAIL')], autoVerdict: 'FAIL', finalVerdict: 'PASS' });
    expect(computeCaseStages(forgedFail).final.verdict).toBe('FAIL');

    const root = tempDir('dv-stages-');
    writeRunManifest(root, {
      protocolVersion: PROTOCOL_VERSION,
      policyVersion: POLICY_VERSION,
      runId: 'stage-run',
      generatedAt: '2026-12-16T00:00:00.000Z',
      cases: [forged],
    });
    expect(() => readRunManifest(root)).toThrow(/Invalid visual-test manifest/);
  });

  it('采集阻塞 / 未运行：各阶段明确 BLOCKED / NA，不出现 PASS', () => {
    const blocked = report({
      assertions: [],
      autoVerdict: 'BLOCKED',
      finalVerdict: 'BLOCKED',
      blockedReason: 'Missing cycle phases: got 0, expected 9',
    });
    const bs = computeCaseStages(blocked);
    expect(bs.capture.verdict).toBe('BLOCKED');
    expect(bs.capture.reason).toContain('Missing cycle phases');
    expect(bs.geometry.verdict).toBe('BLOCKED');
    expect(bs.pixelLayers.verdict).toBe('BLOCKED');
    expect(bs.visualReview.verdict).toBe('BLOCKED');
    expect(bs.final.verdict).toBe('BLOCKED');

    const notRun = report({ frames: [], assertions: [], autoVerdict: 'BLOCKED', finalVerdict: 'NA' });
    const ns = computeCaseStages(notRun);
    expect([ns.capture.verdict, ns.geometry.verdict, ns.pixelLayers.verdict, ns.visualReview.verdict, ns.final.verdict]).toEqual(['NA', 'NA', 'NA', 'NA', 'NA']);
  });

  it('metrics / summary 落盘分阶段计数并校验一致，HTML 显示分阶段验收', () => {
    const fullPass = report({
      caseKey: 'stage-pass-key',
      caseHash: sha256Hex('stage-pass-key'),
      assertions: [assertion('D07_MotionContinuityCheck', 'PASS'), assertion('D12_VisualReviewCheck', 'PASS')],
      review: signed,
      autoVerdict: 'PASS',
      finalVerdict: 'PASS',
    });
    const pending = report({
      caseKey: 'stage-pending-key',
      caseHash: sha256Hex('stage-pending-key'),
      assertions: [
        assertion('D02_AttachmentCheck', 'PASS'),
        assertion('D09_OcclusionCheck', 'PASS', 'PASS on DOM order plus pixel evidence (2/2 checks)'),
        assertion('D12_VisualReviewCheck', 'BLOCKED', 'visual review pending'),
      ],
      autoVerdict: 'PASS',
      finalVerdict: 'BLOCKED',
      blockedReason: 'visual review pending',
    });
    const manifest: ReviewManifest = {
      protocolVersion: PROTOCOL_VERSION,
      policyVersion: POLICY_VERSION,
      runId: 'stage-run-2',
      generatedAt: '2026-12-16T00:00:00.000Z',
      cases: [fullPass, pending],
    };
    const root = tempDir('dv-stages-write-');
    const written = writeRunManifest(root, manifest);
    expect(written.metrics.cases[0]!.stages).toEqual(computeCaseStages(fullPass));
    expect(written.metrics.cases[1]!.stages.pixelLayers.verdict).toBe('PASS');
    expect(written.metrics.cases[1]!.stages.visualReview.verdict).toBe('BLOCKED');
    expect(written.summary.totals.byStage.capture).toEqual({ PASS: 2, FAIL: 0, BLOCKED: 0, NA: 0 });
    expect(written.summary.totals.byStage.pixelLayers).toEqual({ PASS: 1, FAIL: 0, BLOCKED: 0, NA: 1 });
    expect(written.summary.totals.byStage.visualReview).toEqual({ PASS: 1, FAIL: 0, BLOCKED: 1, NA: 0 });
    expect(written.summary.cases[1]!.stages.final.verdict).toBe('BLOCKED');
    const read = readRunManifest(root);
    expect(read.summary.totals.byStage.geometry).toEqual({ PASS: 2, FAIL: 0, BLOCKED: 0, NA: 0 });
    // 篡改 metrics 里的阶段结论必须被读回校验拒绝
    const metricsPath = join(root, 'metrics.json');
    const tampered = JSON.parse(readFileSync(metricsPath, 'utf8'));
    tampered.cases[1].stages.visualReview = { verdict: 'PASS' };
    writeFileSync(metricsPath, JSON.stringify(tampered), 'utf8');
    expect(() => readRunManifest(root)).toThrow(/stages disagree/);
    const html = buildOfflineHtmlReport(manifest);
    expect(html).toContain('分阶段验收');
    expect(html).toContain('像素 / 分层');
    expect(html).toContain('分阶段：');
  });
});
