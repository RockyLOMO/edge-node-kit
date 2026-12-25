/**
 * 60 号 §11 的 U60-04 / U60-07（capture / probes / report / adapter 合同部分）：
 * 画面落盘的编号 / 哈希 / 路径穿越 / PNG 头 / Windows 短路径；锚点探针的相机 / 缩放 / DPR 换算与坐标误用可检出；
 * 轨迹 / 接触探针的映射；状态机顺序 / 次数 / 取消；层序与像素证据；manifest 的往返与篡改拒绝；adapter 基类合同。
 * 全部纯 Node（vitest environment = node），不碰浏览器。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { FakeSvgEl } from '../../fakeSvg.js';
import {
  CaptureSinkError,
  InMemoryCaptureSink,
  MAX_ARTIFACT_PATH_LENGTH,
  MAX_CLIP_ID_LENGTH,
  NodeFileCaptureSink,
  assertSafeSegment,
  clipArtifactId,
  detailArtifactId,
  droppedFrames,
  frameArtifactId,
  frameFileName,
  hasVideoContainerMagic,
  readPngSize,
} from '../../dynamic-visual/capture/frames.js';
import { clipTimingSummary } from '../../dynamic-visual/capture/recording.js';
import {
  convertPoint,
  domGeometryReader,
  fakeSvgGeometryReader,
  parseSvgTransform,
  probeAnchors,
  type AnchorSpec,
  type BBox,
  type ViewTransform,
} from '../../dynamic-visual/probes/anchors.js';
import { contactAnchors, createContactTracker, GROUND_SURFACE } from '../../dynamic-visual/probes/contact.js';
import {
  circlePenetration,
  createMotionObserver,
  plannedPolyline,
  snapshotFromActorMotion,
  snapshotFromPetState,
  traceToSpace,
} from '../../dynamic-visual/probes/trajectory.js';
import { alphaCoverage, occlusionEvidence, probeLayers } from '../../dynamic-visual/probes/layers.js';
import { checkStateSequence, createStateTracker } from '../../dynamic-visual/probes/state.js';
import {
  ManifestError,
  classifyCase,
  computeReviewStatus,
  readCaseManifest,
  readRunManifest,
  writeRunManifest,
} from '../../dynamic-visual/report/manifest.js';
import { LabAdapterBase, SceneAdapterBase, type FrameBody } from '../../dynamic-visual/adapters/contracts.js';
import type {
  ArtifactEntry,
  CaseDef,
  CaseRunReport,
  ClipData,
  FixedClock,
  ReviewManifest,
  RunContext,
} from '../../dynamic-visual/core/types.js';

const tempRoots: string[] = [];
afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// 测试用的最小 PNG / 视频字节
// ---------------------------------------------------------------------------

/** 头部合法的 PNG：签名 + IHDR(w, h) + 若干占位字节 + IEND（内容不是真图像，sink 只认头和宽高） */
function pngBytes(width: number, height: number, fill = 0x11): Uint8Array {
  const bytes = new Uint8Array(33 + 16);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.fill(fill, 33);
  return bytes;
}

function videoBytes(mime: 'video/webm' | 'video/mp4'): Uint8Array {
  const bytes = new Uint8Array(64);
  if (mime === 'video/webm') bytes.set([0x1a, 0x45, 0xdf, 0xa3], 0);
  else bytes.set([0x66, 0x74, 0x79, 0x70], 4);
  return bytes;
}

function clipData(overrides: Partial<ClipData> = {}): ClipData {
  return {
    bytes: videoBytes('video/webm'),
    mime: 'video/webm',
    frames: [
      { tMs: 16, scheduledMs: 16, seq: 0 },
      { tMs: 33, scheduledMs: 33, seq: 1 },
      { tMs: 66, scheduledMs: 50, seq: 3 },
    ],
    nominalFps: 60,
    speed: 1,
    startedAtMs: 0,
    endedAtMs: 66,
    ...overrides,
  };
}

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function captureError(fn: () => unknown): CaptureSinkError {
  try {
    fn();
  } catch (err) {
    if (err instanceof CaptureSinkError) return err;
    throw err;
  }
  throw new Error('expected a CaptureSinkError');
}

// ---------------------------------------------------------------------------
// U60-07：落盘的编号、哈希、路径穿越、PNG 头、短路径
// ---------------------------------------------------------------------------

describe('U60-07 capture sink: ids, hashes, traversal, PNG header, short paths', () => {
  it('numbers frames deterministically and hashes the bytes', () => {
    const sink = new InMemoryCaptureSink();
    const a = sink.saveFrame({ frame: 0, tMs: 0, png: pngBytes(4, 3, 1), width: 4, height: 3, renderSeq: 7 });
    const b = sink.saveFrame({ frame: 3, tMs: 48, png: pngBytes(4, 3, 2), width: 4, height: 3 });
    const big = sink.saveFrame({ frame: 1000, tMs: 50, png: pngBytes(4, 3, 3), width: 4, height: 3 });
    expect(a.id).toBe('frame:000000');
    expect(a.path).toBe('frames/000.png');
    expect(a.kind).toBe('frame');
    expect(a.mime).toBe('image/png');
    expect(a.width).toBe(4);
    expect(a.height).toBe(3);
    expect(a.sizeBytes).toBe(49);
    expect(a.sha256).toBe(sha(pngBytes(4, 3, 1)));
    expect((a as ArtifactEntry & { renderSeq?: number }).renderSeq).toBe(7);
    expect(b.id).toBe('frame:000003');
    expect(b.path).toBe('frames/003.png');
    expect(b.tMs).toBe(48);
    expect(big.path).toBe('frames/1000.png');
    expect(frameArtifactId(3)).toBe('frame:000003');
    expect(frameFileName(12)).toBe('frames/012.png');
    expect(sink.bytesOf(b)).toEqual(pngBytes(4, 3, 2));
    expect(sink.artifacts.map((e) => e.id)).toEqual(['frame:000000', 'frame:000003', 'frame:001000']);
    expect(Array.from(sink.files().keys())).toEqual(['frames/000.png', 'frames/003.png', 'frames/1000.png']);
  });

  it('always saves the full frame and adds detail crops as separate artefacts (css-px rect × dpr × scale)', () => {
    const sink = new InMemoryCaptureSink({ dpr: 2 });
    const entry = sink.saveFrame({
      frame: 1,
      tMs: 16,
      png: pngBytes(200, 100),
      width: 100,
      height: 50,
      viewport: { x: 0, y: 0, width: 100, height: 50, space: 'css-px' },
      detail: {
        rect: { x: 10, y: 20, width: 20, height: 10, space: 'css-px' },
        png: pngBytes(80, 40),
        scale: 2,
        label: 'paw',
      },
    });
    expect(entry.kind).toBe('frame');
    expect(entry.path).toBe('frames/001.png');
    const detail = sink.artifacts[1]!;
    expect(detail.kind).toBe('frame-detail');
    expect(detail.id).toBe(detailArtifactId(1, 'paw'));
    expect(detail.id).toBe('frame:000001#paw');
    expect(detail.path).toBe('frames/001.detail-paw.png');
    expect(detail.width).toBe(80);
    expect(detail.height).toBe(40);
    expect(detail.frame).toBe(1);
    expect(sink.files().has('frames/001.png')).toBe(true);
    const meta = detail as ArtifactEntry & { detailRect?: BBox; scale?: number; dpr: number };
    expect(meta.scale).toBe(2);
    expect(meta.dpr).toBe(2);
    expect(meta.detailRect).toEqual({ x: 10, y: 20, width: 20, height: 10, space: 'css-px' });
  });

  it('rejects a detail rect that lies outside the frame (no window-enlarging to hide cropping)', () => {
    const sink = new InMemoryCaptureSink({ dpr: 1 });
    const err = captureError(() =>
      sink.saveFrame({
        frame: 0,
        tMs: 0,
        png: pngBytes(100, 50),
        width: 100,
        height: 50,
        detail: { rect: { x: 90, y: 0, width: 20, height: 10, space: 'css-px' }, png: pngBytes(20, 10), scale: 1 },
      }),
    );
    expect(err.code).toBe('out-of-frame');
    expect(sink.files().size).toBe(0);
  });

  it('verifies the PNG signature and IHDR width/height against the request (CSS px × dpr)', () => {
    const sink = new InMemoryCaptureSink({ dpr: 2 });
    const wrongSig = captureError(() => sink.saveFrame({ frame: 0, tMs: 0, png: new Uint8Array(64), width: 4, height: 2 }));
    expect(wrongSig.code).toBe('invalid-png');
    const truncated = captureError(() => sink.saveFrame({ frame: 0, tMs: 0, png: pngBytes(8, 4).slice(0, 20), width: 4, height: 2 }));
    expect(truncated.code).toBe('invalid-png');
    const wrongSize = captureError(() => sink.saveFrame({ frame: 0, tMs: 0, png: pngBytes(4, 2), width: 4, height: 2 }));
    expect(wrongSize.code).toBe('size-mismatch');
    expect(wrongSize.message).toMatch(/8x4/);
    expect(sink.files().size).toBe(0);
    const ok = sink.saveFrame({ frame: 0, tMs: 0, png: pngBytes(8, 4), width: 4, height: 2 });
    expect(ok.width).toBe(8);
    expect(readPngSize(pngBytes(123, 45))).toEqual({ width: 123, height: 45 });
    expect(readPngSize(new Uint8Array(40))).toBeNull();
    const badDetail = captureError(() =>
      sink.saveFrame({
        frame: 2,
        tMs: 0,
        png: pngBytes(8, 4),
        width: 4,
        height: 2,
        detail: { rect: { x: 0, y: 0, width: 4, height: 2, space: 'css-px' }, png: pngBytes(8, 4), scale: 2 },
      }),
    );
    expect(badDetail.code).toBe('size-mismatch');
    const svgSpace = captureError(() =>
      sink.saveFrame({
        frame: 3,
        tMs: 0,
        png: pngBytes(8, 4),
        width: 4,
        height: 2,
        detail: { rect: { x: 0, y: 0, width: 4, height: 2, space: 'svg' }, png: pngBytes(16, 8), scale: 2 },
      }),
    );
    expect(svgSpace.code).toBe('out-of-frame');
    expect(svgSpace.message).toMatch(/css-px or device-px/);
  });

  it('rejects path traversal and illegal ids for clips and labels', () => {
    const sink = new InMemoryCaptureSink();
    for (const bad of ['../evil', 'a/b', 'a\\b', '..', '.', 'C:x', 'con', 'nul.txt', 'clip.', 'x..y', '-lead', ' has-space', '']) {
      const err = captureError(() => sink.beginClip(bad));
      expect(err.code, bad).toMatch(/invalid-id|path-traversal/);
    }
    const tooLong = captureError(() => sink.beginClip('a'.repeat(MAX_CLIP_ID_LENGTH + 1)));
    expect(tooLong.code).toBe('invalid-id');
    const badLabel = captureError(() =>
      sink.saveFrame({
        frame: 0,
        tMs: 0,
        png: pngBytes(4, 4),
        width: 4,
        height: 4,
        detail: { rect: { x: 0, y: 0, width: 1, height: 1, space: 'css-px' }, png: pngBytes(2, 2), scale: 2, label: '../../x' },
      }),
    );
    expect(badLabel.code).toBe('path-traversal');
    expect(() => assertSafeSegment('ok-name_1.2', 'x', 48)).not.toThrow();
  });

  it('writes clips with timing, derived slow-motion variants, and never overwrites a different artefact', () => {
    const sink = new InMemoryCaptureSink({ dpr: 1 });
    const notBegun = captureError(() => sink.endClip('start-stop', clipData()));
    expect(notBegun.code).toBe('not-begun');
    sink.beginClip('start-stop', { speeds: [1, 0.25] });
    const video = sink.endClip('start-stop', clipData());
    expect(video.id).toBe('clip:start-stop@1x');
    expect(video.path).toBe('clips/start-stop.webm');
    expect(video.kind).toBe('video');
    expect(video.fps).toBe(60);
    expect(video.speed).toBe(1);
    expect(video.sha256).toBe(sha(videoBytes('video/webm')));
    const timing = sink.artifacts.find((e) => e.kind === 'frame-timing')!;
    expect(timing.id).toBe('clip-timing:start-stop');
    expect(timing.path).toBe('frame-timing/start-stop.json');
    const timingJson = JSON.parse(new TextDecoder().decode(sink.bytesOf(timing)));
    expect(timingJson.frameCount).toBe(3);
    expect(timingJson.dropped).toBe(1);
    expect(timingJson.frames[2].droppedBefore).toBe(1);
    expect(timingJson.meta).toEqual({ speeds: [1, 0.25] });
    // 同一份真实录像的四分之一速：同一 clipId、不同 speed，时序文件相同（不重写、不覆盖）
    const slow = sink.endClip('start-stop', clipData({ speed: 0.25 }));
    expect(slow.id).toBe('clip:start-stop@0.25x');
    expect(slow.path).toBe('clips/start-stop@0.25x.webm');
    expect(sink.artifacts.filter((e) => e.kind === 'frame-timing')).toHaveLength(1);
    // 同一倍率交两次、或换了另一份录像：都拒绝
    expect(captureError(() => sink.endClip('start-stop', clipData())).code).toBe('duplicate');
    expect(captureError(() => sink.endClip('start-stop', clipData({ speed: 0.5, frames: [{ tMs: 5, scheduledMs: 5 }] }))).code).toBe('overwrite');
    // 换容器 / 没字节 / 没时序 都不是合法录像
    const endNew = (id: string, clip: ClipData): CaptureSinkError | null => {
      sink.beginClip(id);
      return captureError(() => sink.endClip(id, clip));
    };
    expect(endNew('bad', clipData({ bytes: videoBytes('video/mp4') }))!.code).toBe('invalid-clip');
    expect(endNew('bad', clipData({ frames: [] }))!.code).toBe('invalid-clip');
    expect(endNew('bad', clipData({ speed: Number.NaN }))!.code).toBe('invalid-clip');
    expect(hasVideoContainerMagic(videoBytes('video/mp4'), 'video/mp4')).toBe(true);
    expect(hasVideoContainerMagic(videoBytes('video/mp4'), 'video/webm')).toBe(false);
    // 同一帧不存两次
    sink.saveFrame({ frame: 5, tMs: 0, png: pngBytes(4, 4), width: 4, height: 4 });
    expect(captureError(() => sink.saveFrame({ frame: 5, tMs: 0, png: pngBytes(4, 4), width: 4, height: 4 })).code).toBe('duplicate');
  });

  it('without seq, drops are estimated from the real arrival gaps (tMs), never from the contiguous schedule — the same number clipTimingSummary reports', () => {
    const interval = 1000 / 60;
    // 采集桥（motionLab.ts recordClip）交回的形态：计划时刻逐帧连续、没有 seq；第 4 帧实际晚了 83ms（≈ 5 个帧间隔）、还有 1 个重复帧
    const bridge = clipData({
      frames: [
        { tMs: 16, scheduledMs: 0 },
        { tMs: 33, scheduledMs: interval },
        { tMs: 50, scheduledMs: 2 * interval },
        { tMs: 133, scheduledMs: 3 * interval },
        { tMs: 133, scheduledMs: 4 * interval },
        { tMs: 150, scheduledMs: 5 * interval },
      ],
    });
    expect(droppedFrames(bridge.frames, 60)).toEqual([0, 0, 0, 4, 0, 0]);
    // 和报告里那段录像的汇总（capture/recording.ts，按真实到达时刻算）是同一个数：两边不能各说各话
    expect(clipTimingSummary(bridge).droppedFrames).toBe(4);
    expect(clipTimingSummary(bridge).duplicateFrames).toBe(1);
    const sink = new InMemoryCaptureSink({ dpr: 1 });
    sink.beginClip('bridge');
    sink.endClip('bridge', bridge);
    const timing = sink.artifacts.find((e) => e.kind === 'frame-timing')!;
    const timingJson = JSON.parse(new TextDecoder().decode(sink.bytesOf(timing)));
    // 以前按计划时刻的差估：桥的计划表连续，这里恒为 0，文件里的「掉帧」就不是实测值
    expect(timingJson.dropped).toBe(4);
    expect(timingJson.frames.map((f: { droppedBefore: number }) => f.droppedBefore)).toEqual([0, 0, 0, 4, 0, 0]);
    // 别的采集方按计划表报缺口（计划差 3 个间隔、实际差 100ms）：同样按到达时刻算，不因为计划表而少报
    const scheduled = clipData({ frames: [{ tMs: 16, scheduledMs: 0 }, { tMs: 33, scheduledMs: interval }, { tMs: 133, scheduledMs: 4 * interval }, { tMs: 150, scheduledMs: 5 * interval }] });
    expect(droppedFrames(scheduled.frames, 60)).toEqual([0, 0, 5, 0]);
    // 间隔 80ms（不到 5 个整间隔）算丢 4 帧：取最近整数，和 clipTimingSummary 的 round 一致
    expect(droppedFrames([{ tMs: 0, scheduledMs: 0 }, { tMs: 80, scheduledMs: interval }], 60)).toEqual([0, 4]);
    expect(droppedFrames([{ tMs: 0, scheduledMs: 0 }, { tMs: 80, scheduledMs: interval }], 30)).toEqual([0, 1]);
    // 有 seq 的照旧按 seq 差（seq 是渲染提交号时才准）；只有一帧带 seq 就退回按到达时刻估
    expect(droppedFrames(clipData().frames, 60)).toEqual([0, 0, 1]);
    expect(droppedFrames([{ tMs: 0, scheduledMs: 0 }, { tMs: 50, scheduledMs: interval, seq: 5 }], 60)).toEqual([0, 2]);
  });

  it('NodeFileCaptureSink writes the planned layout under the case directory and keeps Windows paths short', () => {
    const root = tempDir('xw-dv-capture-');
    const caseDir = join(root, 'a'.repeat(64));
    const sink = new NodeFileCaptureSink(caseDir, { dpr: 1 });
    const longClip = 'c'.repeat(MAX_CLIP_ID_LENGTH);
    const longLabel = 'l'.repeat(32);
    sink.saveFrame({
      frame: 7,
      tMs: 112,
      png: pngBytes(64, 64),
      width: 64,
      height: 64,
      detail: { rect: { x: 0, y: 0, width: 8, height: 8, space: 'css-px' }, png: pngBytes(16, 16), scale: 2, label: longLabel },
    });
    sink.beginClip(longClip);
    sink.endClip(longClip, clipData({ mime: 'video/mp4', bytes: videoBytes('video/mp4'), speed: 0.25 }));
    const paths = sink.artifacts.map((e) => e.path);
    expect(paths).toEqual([`frames/007.png`, `frames/007.detail-${longLabel}.png`, `frame-timing/${longClip}.json`, `clips/${longClip}@0.25x.mp4`]);
    for (const entry of sink.artifacts) {
      expect(entry.path.length).toBeLessThanOrEqual(MAX_ARTIFACT_PATH_LENGTH);
      expect(entry.path.includes('\\')).toBe(false);
      expect(readFileSync(sink.absolutePath(entry))).toBeDefined();
      expect(createHash('sha256').update(readFileSync(sink.absolutePath(entry))).digest('hex')).toBe(entry.sha256);
      expect(sink.absolutePath(entry).length).toBeLessThan(260);
    }
    expect(clipArtifactId(longClip, 0.25)).toBe(`clip:${longClip}@0.25x`);
    // 同样字节再写一次是幂等的；不同字节拒绝覆盖
    const again = new NodeFileCaptureSink(caseDir, { dpr: 1 });
    again.saveFrame({ frame: 7, tMs: 112, png: pngBytes(64, 64), width: 64, height: 64 });
    const clash = new NodeFileCaptureSink(caseDir, { dpr: 1 });
    const err = captureError(() => clash.saveFrame({ frame: 7, tMs: 112, png: pngBytes(64, 64, 0x22), width: 64, height: 64 }));
    expect(err.code).toBe('overwrite');
  });

  it('refuses invalid dpr and non-finite frame fields', () => {
    expect(() => new InMemoryCaptureSink({ dpr: 0 })).toThrow(CaptureSinkError);
    const sink = new InMemoryCaptureSink();
    expect(captureError(() => sink.saveFrame({ frame: -1, tMs: 0, png: pngBytes(1, 1), width: 1, height: 1 })).code).toBe('invalid-id');
    expect(captureError(() => sink.saveFrame({ frame: 1_000_000, tMs: 0, png: pngBytes(1, 1), width: 1, height: 1 })).code).toBe('invalid-id');
    expect(captureError(() => sink.saveFrame({ frame: 0, tMs: Number.NaN, png: pngBytes(1, 1), width: 1, height: 1 })).code).toBe('invalid-id');
    expect(captureError(() => sink.saveFrame({ frame: 0, tMs: 0, png: pngBytes(1, 1), width: 1, height: 1, cycle: Number.POSITIVE_INFINITY })).code).toBe('invalid-id');
  });
});

// ---------------------------------------------------------------------------
// U60-04：锚点探针的坐标换算与误用检出
// ---------------------------------------------------------------------------

interface Fixture {
  root: FakeSvgEl;
  camera: ViewTransform;
  reader: ReturnType<typeof fakeSvgGeometryReader>;
}

/** viewBox "100 50 200 100" 放进 400×200 的 CSS 框：scale 2、偏移 (-200, -100) */
function makeFixture(): Fixture {
  const root = new FakeSvgEl('svg');
  root.setAttribute('viewBox', '100 50 200 100');
  root.setAttribute('width', '400');
  root.setAttribute('height', '200');
  const body = new FakeSvgEl('g');
  body.setAttribute('transform', 'translate(150 120)');
  root.appendChild(body);
  const paw = new FakeSvgEl('g');
  paw.setAttribute('data-paw', '1');
  paw.setAttribute('data-origin', '2,1');
  paw.setAttribute('data-bbox', '0,0,4,2');
  paw.setAttribute('transform', 'translate(5 5)');
  body.appendChild(paw);
  const wrap = new FakeSvgEl('g');
  wrap.setAttribute('transform', 'translate(1 1)');
  wrap.setAttribute('data-bbox', '0,0,4,2');
  paw.appendChild(wrap);
  const head = new FakeSvgEl('circle');
  head.setAttribute('id', 'head');
  head.setAttribute('cx', '30');
  head.setAttribute('cy', '40');
  head.setAttribute('r', '5');
  body.appendChild(head);
  const hidden = new FakeSvgEl('rect');
  hidden.setAttribute('data-bbox', '0,0,10,10');
  hidden.setAttribute('display', 'none');
  body.appendChild(hidden);
  const zero = new FakeSvgEl('g');
  zero.setAttribute('data-bbox', '3,3,0,0');
  body.appendChild(zero);
  return { root, camera: { cameraX: 100, cameraY: 50, zoom: 1, dpr: 2 }, reader: fakeSvgGeometryReader(root) };
}

describe('U60-04 anchor probe: explicit svg / world / css-px / device-px conversion', () => {
  it('reads the same node in every space with the expected camera, viewBox scale and DPR', () => {
    const { reader, camera } = makeFixture();
    const specs: AnchorSpec<FakeSvgEl>[] = [
      { id: 'paw', ownerId: 'pet', selector: '[data-paw="1"]', space: 'svg' },
      { id: 'paw_world', ownerId: 'pet', selector: '[data-paw="1"]', space: 'world' },
      { id: 'paw_css', ownerId: 'pet', selector: '[data-paw="1"]', space: 'css-px' },
      { id: 'paw_dev', ownerId: 'pet', selector: '[data-paw="1"]', space: 'device-px' },
      { id: 'head', ownerId: 'pet', selector: '#head', space: 'world' },
      { id: 'socket', ownerId: 'pet', selector: '[data-paw="1"] g', at: { attr: 'data-origin' }, space: 'svg' },
    ];
    const out = probeAnchors({ reader, frame: 0, anchors: specs, view: camera });
    expect(out.result.verdict).toBe('PASS');
    expect(out.result.actual).toBe(6);
    expect(out.result.limit).toBe(6);
    const byId = new Map(out.anchors.map((a) => [a.id, a]));
    // 包围盒中心 (2,1) 经 translate(5 5)、translate(150 120) → svg (157,126)
    expect(byId.get('paw')!.p).toEqual({ x: 157, y: 126, space: 'svg' });
    // world = svg / zoom + camera（本仓库相机就是 viewBox 原点）
    expect(byId.get('paw_world')!.p).toEqual({ x: 257, y: 176, space: 'world' });
    // viewBox "100 50 200 100" → 400×200：scale 2，偏移 (−200, −100)
    expect(byId.get('paw_css')!.p).toEqual({ x: 114, y: 152, space: 'css-px' });
    expect(byId.get('paw_dev')!.p).toEqual({ x: 228, y: 304, space: 'device-px' });
    expect(byId.get('head')!.p).toEqual({ x: 280, y: 210, space: 'world' });
    // data-origin 是爪子组上的 "x,y"：局部 (2,1) 经 translate(1 1)、translate(5 5)、translate(150 120)
    expect(byId.get('socket')!.p).toEqual({ x: 158, y: 127, space: 'svg' });
    expect(byId.get('paw')!.visible).toBe(true);
    expect(byId.get('paw')!.zIndex).toBe(1);
    expect(byId.get('head')!.zIndex).toBe(3);
  });

  it('applies zoom explicitly and converts between spaces round-trip (world ↔ svg ↔ css ↔ device)', () => {
    const { reader } = makeFixture();
    const zoomed: ViewTransform = { cameraX: 100, cameraY: 50, zoom: 2, dpr: 2 };
    const out = probeAnchors({ reader, frame: 0, anchors: [{ id: 'paw', ownerId: 'pet', selector: '[data-paw="1"]', space: 'world' }], view: zoomed });
    expect(out.anchors[0]!.p).toEqual({ x: 178.5, y: 113, space: 'world' });
    const svgToCss = reader.screenCtm(reader.root)!;
    const ctx = { view: zoomed, svgToCss };
    const world: { x: number; y: number; space: 'world' } = { x: 178.5, y: 113, space: 'world' };
    const svg = convertPoint(world, 'svg', ctx)!;
    const css = convertPoint(world, 'css-px', ctx)!;
    const dev = convertPoint(world, 'device-px', ctx)!;
    expect(svg).toEqual({ x: 157, y: 126, space: 'svg' });
    expect(css).toEqual({ x: 114, y: 152, space: 'css-px' });
    expect(dev).toEqual({ x: 228, y: 304, space: 'device-px' });
    expect(convertPoint(dev, 'world', ctx)).toEqual(world);
    expect(convertPoint(css, 'svg', ctx)).toEqual(svg);
    expect(convertPoint(world, 'world', ctx)).toEqual(world);
    // 没有 svg→css 矩阵就不换：返回 null，不拿原数字冒充
    expect(convertPoint(world, 'css-px', { view: zoomed })).toBeNull();
    expect(convertPoint(css, 'device-px', { view: zoomed })).toEqual(dev);
    // 把 svg 的数字直接当 world 用会被 space 标签抓住：数值差了一个相机
    expect(svg!.x).not.toBe(world.x);
    expect(svg!.space).not.toBe(world.space);
  });

  it('reports missing nodes as BLOCKED naming them, never as 0, and flags invisible / zero-size nodes', () => {
    const { reader, camera, root } = makeFixture();
    root.children[0]!.children[1]!.style.opacity = '0';
    const out = probeAnchors({
      reader,
      frame: 4,
      anchors: [
        { id: 'gone', ownerId: 'pet', selector: '[data-paw="9"]', space: 'world' },
        { id: 'hidden', ownerId: 'pet', selector: 'rect', space: 'world' },
        { id: 'zero', ownerId: 'pet', selector: 'g[data-bbox="3,3,0,0"]', space: 'world' },
        { id: 'faded', ownerId: 'pet', selector: '#head', space: 'world' },
        { id: 'badattr', ownerId: 'pet', selector: '#head', at: { attr: 'data-nope' }, space: 'world' },
        { id: 'dup', ownerId: 'pet', selector: '#head', space: 'world' },
        { id: 'dup', ownerId: 'pet', selector: '#head', space: 'world' },
        { id: 'badselector', ownerId: 'pet', selector: 'head:visible', space: 'world' },
      ],
      view: camera,
    });
    expect(out.result.verdict).toBe('BLOCKED');
    // 选择器解析不了和选择器找不到节点是同一种「没有这个节点」：都进 missing
    expect(out.missing).toEqual(['gone', 'badselector']);
    expect(out.unresolved).toEqual(['badattr', 'dup']);
    expect(out.result.reason).toContain('gone: node not found');
    expect(out.result.reason).toContain('badattr: attribute "data-nope"');
    expect(out.result.reason).toContain('dup: duplicate anchor id');
    const byId = new Map(out.anchors.map((a) => [a.id, a]));
    expect(byId.get('hidden')!.visible).toBe(false);
    expect(byId.get('hidden')!.meta!.invisibleBecause).toBe('display:none');
    expect(byId.get('zero')!.visible).toBe(false);
    expect(byId.get('zero')!.meta!.invisibleBecause).toBe('zero-size');
    expect(byId.get('faded')!.visible).toBe(false);
    expect(byId.get('faded')!.meta!.invisibleBecause).toBe('opacity:0');
    expect(byId.has('gone')).toBe(false);
    // 第一个 dup 是合法锚点，第二个才因重复被拒：解析出 hidden / zero / faded / dup 四个
    expect(out.result.actual).toBe(4);
    expect(out.result.limit).toBe(8);
    // 无效的 view：整组 BLOCKED，点名原因
    const bad = probeAnchors({ reader, frame: 0, anchors: [{ id: 'head', ownerId: 'pet', selector: '#head', space: 'world' }], view: { cameraX: 0, cameraY: 0, zoom: 0, dpr: 1 } });
    expect(bad.result.verdict).toBe('BLOCKED');
    expect(bad.result.reason).toMatch(/view\.zoom/);
    expect(bad.anchors).toHaveLength(0);
  });

  it('blocks css-px / device-px when the svg has no CSS size, and parses transforms strictly', () => {
    const root = new FakeSvgEl('svg');
    root.setAttribute('viewBox', '0 0 10 10');
    const g = new FakeSvgEl('g');
    g.setAttribute('data-bbox', '0,0,2,2');
    root.appendChild(g);
    const reader = fakeSvgGeometryReader(root);
    const out = probeAnchors({ reader, frame: 0, anchors: [{ id: 'a', ownerId: 'x', selector: 'g', space: 'css-px' }], view: { cameraX: 0, cameraY: 0, zoom: 1, dpr: 1 } });
    expect(out.result.verdict).toBe('BLOCKED');
    expect(out.result.reason).toMatch(/screen matrix/);
    expect(parseSvgTransform('translate(10,20) scale(2) rotate(90)')).toEqual(parseSvgTransform('translate(10 20) scale(2) rotate(90 0 0)'));
    expect(parseSvgTransform('translate(1 2) matrix(1,0,0,1,5,6)')).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 6, f: 8 });
    expect(parseSvgTransform('skewX(30)')).toBeNull();
    expect(parseSvgTransform('translate(a)')).toBeNull();
    expect(parseSvgTransform('translate(1) junk')).toBeNull();
    expect(parseSvgTransform('')).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
    expect(() => fakeSvgGeometryReader(g)).toThrow(/must be an <svg>/);
  });

  it('domGeometryReader reads real getBBox / getCTM / getScreenCTM / computed style from an element tree', () => {
    type Mini = {
      tag: string;
      attrs: Record<string, string>;
      style: { display: string; visibility: string; opacity: string; zIndex: string };
      parent: Mini | null;
      kids: Mini[];
      bbox: BBox;
      ctm: { a: number; b: number; c: number; d: number; e: number; f: number };
    };
    const mk = (tag: string, bbox: BBox, ctm: Mini['ctm'], parent?: Mini): Mini => {
      const el: Mini = { tag, attrs: {}, style: { display: 'block', visibility: 'visible', opacity: '1', zIndex: 'auto' }, parent: null, kids: [], bbox, ctm };
      if (parent) {
        el.parent = parent;
        parent.kids.push(el);
      }
      return el;
    };
    const svg = mk('svg', { x: 0, y: 0, width: 100, height: 100 }, { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
    svg.attrs.viewBox = '0 0 100 100';
    const group = mk('g', { x: 0, y: 0, width: 10, height: 10 }, { a: 2, b: 0, c: 0, d: 2, e: 10, f: 10 }, svg);
    const paw = mk('g', { x: 1, y: 1, width: 2, height: 2 }, { a: 2, b: 0, c: 0, d: 2, e: 12, f: 12 }, group);
    paw.attrs['data-paw'] = '1';
    const faded = mk('circle', { x: 0, y: 0, width: 4, height: 4 }, { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }, group);
    faded.style.opacity = '0';
    const all: Mini[] = [];
    const walk = (n: Mini): void => {
      for (const k of n.kids) {
        all.push(k);
        walk(k);
      }
    };
    walk(svg);
    // 把假树伪装成 SVGSVGElement：每个节点只包一次（reader 用对象身份查文档序），只实现 reader 用到的方法
    const wraps = new Map<Mini, unknown>();
    const asElement = (n: Mini): unknown => {
      let w = wraps.get(n);
      if (!w) {
        w = {
          getAttribute: (name: string) => (name in n.attrs ? n.attrs[name] : null),
          get parentElement() {
            return n.parent ? asElement(n.parent) : null;
          },
          getBBox: () => n.bbox,
          getCTM: () => n.ctm,
          getScreenCTM: () => ({ ...n.ctm, e: n.ctm.e + 3, f: n.ctm.f + 4 }),
        };
        wraps.set(n, w);
      }
      return w;
    };
    const fakeRoot = asElement(svg) as SVGSVGElement;
    Object.assign(fakeRoot, {
      querySelector: (sel: string) => {
        if (sel === '[data-paw="1"]') return asElement(paw);
        if (sel === 'circle') return asElement(faded);
        return null;
      },
      querySelectorAll: () => all.map(asElement),
    });
    const prevGCS = globalThis.getComputedStyle;
    (globalThis as { getComputedStyle: unknown }).getComputedStyle = (el: unknown) => {
      for (const [m, w] of wraps) if (w === el) return m.style;
      return { display: 'block', visibility: 'visible', opacity: '1', zIndex: 'auto' };
    };
    try {
      const reader = domGeometryReader(fakeRoot);
      const out = probeAnchors({
        reader,
        frame: 0,
        anchors: [
          { id: 'paw', ownerId: 'pet', selector: '[data-paw="1"]', space: 'svg' },
          { id: 'paw_css', ownerId: 'pet', selector: '[data-paw="1"]', space: 'css-px' },
          { id: 'faded', ownerId: 'pet', selector: 'circle', space: 'svg' },
        ],
        view: { cameraX: 0, cameraY: 0, zoom: 1, dpr: 1 },
      });
      expect(out.result.verdict).toBe('PASS');
      const byId = new Map(out.anchors.map((a) => [a.id, a]));
      // 包围盒中心 (2,2) × scale 2 + (12,12)
      expect(byId.get('paw')!.p).toEqual({ x: 16, y: 16, space: 'svg' });
      // screenCTM 多了 (3,4) 的页面偏移
      expect(byId.get('paw_css')!.p).toEqual({ x: 19, y: 20, space: 'css-px' });
      expect(byId.get('paw')!.zIndex).toBe(1);
      expect(byId.get('faded')!.visible).toBe(false);
      expect(byId.get('faded')!.meta!.invisibleBecause).toBe('opacity:0');
    } finally {
      if (prevGCS) (globalThis as { getComputedStyle: unknown }).getComputedStyle = prevGCS;
      else delete (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
    }
  });
});

// ---------------------------------------------------------------------------
// 轨迹 / 接触探针
// ---------------------------------------------------------------------------

describe('trajectory and contact probes map production traces to world-space samples', () => {
  it('observes actor motion: root / trace / plannedTrace, speeds, blocked / replan events, independent penetration', () => {
    const observer = createMotionObserver({
      plan: plannedPolyline({ x: 0, y: 0 }, [{ x: 10, y: 0 }, { x: 10, y: 10 }]),
      start: { x: 0, y: 0 },
      footprintRadius: 4,
      obstacles: [{ kind: 'rect', minX: 12, minY: 0, maxX: 20, maxY: 20 }],
      stillEpsilon: 1e-6,
    });
    const travel = (screen: number, ground: number, moveTimeMs: number, blocked = false): { screen: number; ground: number; moveTimeMs: number; blocked: boolean; replanNeeded: boolean } => ({ screen, ground, moveTimeMs, blocked, replanNeeded: blocked });
    const f0 = observer.observe({
      frame: 0,
      tMs: 0,
      dtMs: 100,
      current: snapshotFromActorMotion({ x: 10, y: 0, facingDir: 'right', path: [{ x: 10, y: 10 }], trace: [{ x: 10, y: 0 }], frameTravel: travel(10, 12, 100), walkPhase: 0.5 }),
      surface: GROUND_SURFACE,
      replanCount: 0,
    });
    expect(f0.root).toEqual({ x: 10, y: 0, space: 'world' });
    expect(f0.trace).toEqual([{ x: 0, y: 0, space: 'world' }, { x: 10, y: 0, space: 'world' }]);
    expect(f0.plannedTrace).toEqual([{ x: 0, y: 0, space: 'world' }, { x: 10, y: 0, space: 'world' }, { x: 10, y: 10, space: 'world' }]);
    expect(f0.events).toEqual(['start']);
    expect(f0.state.moving).toBe(true);
    expect(f0.state.speedScreen).toBe(100);
    expect(f0.state.speedGround).toBe(120);
    expect(f0.state.gaitGroundSpeed).toBe(120);
    expect(f0.state.groundSource).toBe('frameTravel');
    expect(f0.state.penetration).toBe(2);
    expect(f0.state.supportFootIds).toBeUndefined();
    expect(f0.state.blocked).toBe(false);
    expect(f0.state.grounded).toBe(true);

    const f1 = observer.observe({
      frame: 1,
      tMs: 100,
      dtMs: 50,
      current: snapshotFromActorMotion({ x: 10, y: 5, facingDir: 'down', path: [{ x: 10, y: 10 }], trace: [], frameTravel: travel(5, 6, 50) }),
      surface: GROUND_SURFACE,
      events: ['door_open'],
      replanCount: 0,
    });
    expect(f1.events).toEqual(['turn:down', 'door_open']);
    expect(f1.state.speedScreen).toBe(100);
    expect(f1.state.penetration).toBe(2);
    expect(f1.state.jogging).toBe(false);
    expect(f1.state.walkPhase).toBeUndefined();

    const f2 = observer.observe({
      frame: 2,
      tMs: 150,
      dtMs: 50,
      current: snapshotFromActorMotion({ x: 10, y: 5, facingDir: 'down', path: [{ x: 10, y: 10 }], trace: [], frameTravel: travel(0, 0, 0, true) }),
      surface: GROUND_SURFACE,
      replanCount: 0,
    });
    expect(f2.events).toEqual(['blocked', 'stall']);
    expect(f2.state.moving).toBe(false);
    expect(f2.state.blocked).toBe(true);
    expect(f2.state.speedScreen).toBe(0);
    expect(f2.state.moveTimeMs).toBe(0);
    expect(f2.trace).toEqual([{ x: 10, y: 5, space: 'world' }]);

    const f3 = observer.observe({
      frame: 3,
      tMs: 200,
      dtMs: 50,
      current: snapshotFromActorMotion({ x: 10, y: 6, facingDir: 'down', path: [{ x: 10, y: 10 }], trace: [], frameTravel: travel(1, 1, 50) }),
      surface: GROUND_SURFACE,
      replanCount: 1,
    });
    expect(f3.events).toEqual(['replan', 'start']);
    expect(f3.state.replanned).toBe(true);
    const f4 = observer.observe({
      frame: 4,
      tMs: 250,
      dtMs: 50,
      current: snapshotFromActorMotion({ x: 10, y: 7, facingDir: 'down', path: [], trace: [], frameTravel: travel(1, 1, 50) }),
      surface: GROUND_SURFACE,
      replanCount: 1,
      events: ['arrive'],
    });
    expect(f4.events).toEqual(['arrive']);
    expect(f4.state.replanned).toBe(false);
    observer.reset();
    const again = observer.observe({ frame: 0, tMs: 0, dtMs: 16, current: snapshotFromActorMotion({ x: 0, y: 0, facingDir: 'down', path: [], frameTravel: travel(0, 0, 0) }), surface: GROUND_SURFACE });
    expect(again.events).toEqual([]);
    expect(again.state.moving).toBe(false);
  });

  it('observes pet state without frameTravel: displacement speeds, stuck = blocked, lift = not grounded, no penetration without independent obstacles', () => {
    const observer = createMotionObserver();
    const f0 = observer.observe({ frame: 0, tMs: 0, dtMs: 100, current: snapshotFromPetState({ x: 0, y: 0, facingDir: 'down', path: [{ x: 5, y: 5 }] }), surface: GROUND_SURFACE });
    expect(f0.state.groundSource).toBe('displacement');
    expect(f0.state.speedScreen).toBe(0);
    expect(f0.state.speedGround).toBe(0);
    expect(f0.state).not.toHaveProperty('penetration');
    const f1 = observer.observe({ frame: 1, tMs: 100, dtMs: 100, current: snapshotFromPetState({ x: 3, y: 4, facingDir: 'right', path: [{ x: 5, y: 5 }], trace: [{ x: 3, y: 4 }] }), surface: GROUND_SURFACE });
    expect(f1.state.speedScreen).toBe(50);
    expect(f1.state.speedGround).toBe(50);
    expect(f1.state.gaitGroundSpeed).toBe(50);
    expect(f1.state.moveTimeMs).toBe(100);
    const f2 = observer.observe({ frame: 2, tMs: 200, dtMs: 100, current: snapshotFromPetState({ x: 3, y: 4, facingDir: 'right', path: [{ x: 5, y: 5 }], stuckMs: 100 }), surface: GROUND_SURFACE });
    expect(f2.state.blocked).toBe(true);
    // 顶住不动但路径还在：是 stall（不是 stop）
    expect(f2.events).toEqual(['blocked', 'stall']);
    const swim = observer.observe({ frame: 3, tMs: 300, dtMs: 100, current: snapshotFromPetState({ x: 3, y: 4, facingDir: 'right', path: [], lift: 12 }), surface: { kind: 'water', normalX: 0, normalY: -1 } });
    expect(swim.state.grounded).toBe(false);
    expect(swim.state.lift).toBe(12);
    expect(swim.state.surface).toBe('water');
    expect(swim.events).toContain('surface:water');
    // 独立 fixture 障碍的穿透深度：圆心在矩形里 = 半径 + 到最近边的距离；在外 = 半径 − 到矩形的距离
    expect(circlePenetration(15, 10, 4, { kind: 'rect', minX: 12, minY: 0, maxX: 20, maxY: 20 })).toBe(7);
    expect(circlePenetration(15, 10, 4, { kind: 'rect', minX: 12, minY: 0, maxX: 16, maxY: 14 })).toBe(5);
    expect(circlePenetration(10, 10, 4, { kind: 'rect', minX: 12, minY: 0, maxX: 20, maxY: 20 })).toBe(2);
    expect(circlePenetration(0, 0, 4, { kind: 'circle', x: 10, y: 0, r: 3 })).toBe(0);
    expect(circlePenetration(10, 0, 4, { kind: 'circle', x: 10, y: 0, r: 3 })).toBe(7);
    const svgToCss = { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 };
    expect(traceToSpace([{ x: 1, y: 1 }], 'css-px', { view: { cameraX: 0, cameraY: 0, zoom: 1, dpr: 1 }, svgToCss })).toEqual([{ x: 2, y: 2, space: 'css-px' }]);
    expect(traceToSpace([{ x: 1, y: 1 }], 'css-px', { view: { cameraX: 0, cameraY: 0, zoom: 1, dpr: 1 } })).toBeNull();
  });

  it('tracks per-foot contact windows: plant / lift / lost, drift, footprint timing, and world-space anchors', () => {
    const tracker = createContactTracker();
    const foot = (id: string, x: number, y: number, inContact: boolean) => ({ id, x, y, inContact });
    const f0 = tracker.observe({ frame: 0, tMs: 0, feet: [foot('a', 10, 0, true), foot('b', 8, 2, true)], surface: GROUND_SURFACE, footsteps: [{ x: 10, y: 0, side: 1, footId: 'a' }] });
    expect(f0.supportFootIds).toEqual(['a', 'b']);
    expect(f0.grounded).toBe(true);
    expect(f0.contactNormal).toEqual({ x: 0, y: -1 });
    expect(f0.events).toEqual(['plant:a', 'plant:b', 'footstep', 'footstep:a']);
    expect(f0.result.verdict).toBe('PASS');
    const f1 = tracker.observe({ frame: 1, tMs: 16, feet: [foot('a', 10, 3, false), foot('b', 8, 2, true)], surface: GROUND_SURFACE });
    expect(f1.supportFootIds).toEqual(['b']);
    expect(f1.events).toEqual(['lift:a']);
    expect(f1.grounded).toBe(true);
    const f2 = tracker.observe({ frame: 2, tMs: 32, feet: [foot('a', 10, 5, true), foot('b', 8, 2, false)], surface: GROUND_SURFACE, footsteps: [{ x: 10, y: 5, side: -1, footId: 'a' }] });
    expect(f2.supportFootIds).toEqual(['a']);
    expect(f2.events).toEqual(['plant:a', 'lift:b', 'footstep', 'footstep:a']);
    const f3 = tracker.observe({ frame: 3, tMs: 48, feet: [foot('a', 10, 5.5, true)], surface: GROUND_SURFACE });
    expect(f3.contacts.find((c) => c.footId === 'a' && c.startFrame === 2)!.drift).toBe(0.5);
    expect(f3.contacts.find((c) => c.footId === 'a' && c.startFrame === 2)!.printFrames).toEqual([2]);
    const f4 = tracker.observe({ frame: 4, tMs: 64, feet: [], surface: GROUND_SURFACE });
    expect(f4.events).toEqual(['lost:a']);
    expect(f4.grounded).toBe(false);
    expect(f4.supportFootIds).toEqual([]);
    const windows = tracker.contacts.filter((c) => c.footId === 'a');
    expect(windows.map((w) => [w.startFrame, w.endFrame, w.endReason])).toEqual([[0, 1, 'lift'], [2, 4, 'lost']]);
    expect(tracker.maxDrift().get('a')).toBe(0.5);
    expect(tracker.maxDrift().get('b')).toBe(0);
    expect(tracker.maxPrintLagFrames().get('a')).toBe(0);
    const anchors = contactAnchors(f3, [foot('a', 10, 5.5, true)], 'pet');
    expect(anchors).toEqual([{ id: 'support_foot_a', p: { x: 10, y: 5.5, space: 'world' }, ownerId: 'pet', visible: true, meta: { footId: 'a', inContact: true, drift: 0.5, offset: 0.5 } }]);
    // 非法观察：重复 id / 非有限坐标 → BLOCKED 并点名，不进接触窗（第一只合法的 b 照常落地）
    const bad = tracker.observe({ frame: 5, tMs: 80, feet: [foot('a', Number.NaN, 0, true), foot('b', 1, 1, true), foot('b', 2, 2, true)], surface: GROUND_SURFACE });
    expect(bad.result.verdict).toBe('BLOCKED');
    expect(bad.result.reason).toContain('non-finite');
    expect(bad.result.reason).toContain('duplicate foot id');
    expect(bad.supportFootIds).toEqual(['b']);
    expect(bad.result.actual).toBe(1);
    expect(bad.result.limit).toBe(3);
    expect(() => tracker.observe({ frame: 5, tMs: 96, feet: [], surface: GROUND_SURFACE })).not.toThrow();
    const regress = createContactTracker();
    regress.observe({ frame: 3, tMs: 0, feet: [], surface: GROUND_SURFACE });
    expect(regress.observe({ frame: 2, tMs: 16, feet: [], surface: GROUND_SURFACE }).result.verdict).toBe('BLOCKED');
  });
});

// ---------------------------------------------------------------------------
// 层序 / 像素证据 与 状态机顺序
// ---------------------------------------------------------------------------

describe('layer probe and state sequence check', () => {
  it('reads paint order, opacity chain and optional pixel alpha evidence', () => {
    const root = new FakeSvgEl('svg');
    root.setAttribute('viewBox', '0 0 100 100');
    root.setAttribute('width', '100');
    root.setAttribute('height', '100');
    const back = new FakeSvgEl('rect');
    back.setAttribute('data-bbox', '10,10,20,20');
    back.style.opacity = '0.5';
    root.appendChild(back);
    const front = new FakeSvgEl('g');
    front.setAttribute('data-bbox', '20,20,20,20');
    front.style.opacity = '0.5';
    root.appendChild(front);
    const hidden = new FakeSvgEl('g');
    hidden.setAttribute('data-bbox', '0,0,5,5');
    hidden.setAttribute('display', 'none');
    root.appendChild(hidden);
    const reader = fakeSvgGeometryReader(root);
    const out = probeLayers({ reader, frame: 0, layers: [{ id: 'sleeve_outer', selector: 'g:not-hidden' }, { id: 'x', selector: 'nope' }] });
    expect(out.result.verdict).toBe('BLOCKED');
    expect(out.result.reason).toContain('x: node not found');
    const ok = probeLayers({ reader, frame: 0, layers: [{ id: 'back', element: back }, { id: 'front', element: front }, { id: 'hidden', selector: 'g[display="none"]' }] });
    expect(ok.result.verdict).toBe('PASS');
    const [b, f, h] = ok.nodes as [typeof ok.nodes[number], typeof ok.nodes[number], typeof ok.nodes[number]];
    expect(b.paintIndex).toBe(0);
    expect(f.paintIndex).toBe(1);
    expect(b.opacity).toBe(0.5);
    expect(f.opacity).toBe(0.5);
    expect(b.bboxCss).toEqual({ x: 10, y: 10, width: 20, height: 20 });
    expect(h.visible).toBe(false);
    const noPixels = occlusionEvidence(f, b);
    expect(noPixels.frontPaintsAbove).toBe(true);
    expect(noPixels.overlap).toEqual({ x: 20, y: 20, width: 10, height: 10 });
    expect(noPixels.overlapAlpha).toBeNull();
    let asked: BBox | null = null;
    const withPixels = occlusionEvidence(f, b, (rect, frame) => {
      asked = rect;
      expect(frame).toBe(9);
      // 10×10 的重叠区：一半像素不透明
      const data = new Uint8ClampedArray(10 * 10 * 4);
      for (let i = 0; i < 50; i++) data[i * 4 + 3] = 255;
      return { width: 10, height: 10, data };
    }, 9);
    expect(asked).toEqual({ x: 20, y: 20, width: 10, height: 10 });
    expect(withPixels.overlapAlpha).toEqual({ coverage: 0.5, meanAlpha: 0.5 });
    expect(alphaCoverage(null)).toEqual({ coverage: 0, meanAlpha: 0, sampled: 0 });
    const chain = new FakeSvgEl('g');
    chain.setAttribute('data-bbox', '0,0,1,1');
    chain.style.opacity = '0.5';
    front.appendChild(chain);
    const chained = probeLayers({ reader, frame: 0, layers: [{ id: 'chain', element: chain }] });
    expect(chained.nodes[0]!.opacity).toBe(0.25);
  });

  it('records state transitions with timestamps and checks order, count and cancel', () => {
    const tracker = createStateTracker('closed');
    expect(tracker.observe(0, 0, 'closed', ['approach'])).toEqual(['approach']);
    expect(tracker.observe(1, 16, 'opening', ['door_open'])).toEqual(['state:closed>opening', 'door_open']);
    expect(tracker.observe(2, 32, 'opening')).toEqual([]);
    expect(tracker.observe(3, 48, 'open', ['pass_through'])).toEqual(['state:opening>open', 'pass_through']);
    expect(tracker.transitions).toEqual([
      { from: 'closed', to: 'opening', frame: 1, tMs: 16 },
      { from: 'opening', to: 'open', frame: 3, tMs: 48 },
    ]);
    expect(tracker.current).toBe('open');
    const good = checkStateSequence(tracker.events, ['approach', 'door_open', 'pass_through']);
    expect(good.result.verdict).toBe('PASS');
    expect(good.matched.get('door_open')).toBe(1);
    const outOfOrder = checkStateSequence(tracker.events, ['door_open', 'approach']);
    expect(outOfOrder.result.verdict).toBe('FAIL');
    expect(outOfOrder.errors.some((e) => /out of order/.test(e.message))).toBe(true);
    const missing = checkStateSequence(tracker.events, ['approach', 'door_close']);
    expect(missing.result.verdict).toBe('FAIL');
    expect(missing.errors.map((e) => e.message).join(' ')).toMatch(/"door_close" observed 0 time\(s\), expected 1/);
    expect(checkStateSequence(tracker.events, [{ event: 'approach', count: 0 }]).result.verdict).toBe('FAIL');
    expect(checkStateSequence([], ['approach']).errors[0]!.message).toMatch(/No transition events/);
    expect(() => tracker.observe(1, 60, 'open')).toThrow(/goes back/);
    expect(() => createStateTracker('')).toThrow();
    // 半状态：开始了没完成也没取消；提前完成：没开始就完成；重复提交：既完成又取消
    const ev = (event: string, frame: number) => ({ event, frame, tMs: frame * 16 });
    const half = checkStateSequence([ev('open_start', 0), ev('open_start', 5)], [{ event: 'open_start', count: 2, finish: 'open_done', cancel: 'open_cancel' }]);
    expect(half.result.verdict).toBe('FAIL');
    expect(half.errorFrames).toEqual([0, 5]);
    expect(half.errors.map((e) => e.message).join(' ')).toMatch(/half state/);
    const early = checkStateSequence([ev('open_done', 0), ev('open_start', 1), ev('open_done', 2)], [{ event: 'open_start', finish: 'open_done', cancel: 'open_cancel' }]);
    expect(early.errors.map((e) => e.message).join(' ')).toMatch(/early completion/);
    const both = checkStateSequence([ev('open_start', 0), ev('open_done', 1), ev('open_cancel', 2)], [{ event: 'open_start', finish: 'open_done', cancel: 'open_cancel' }]);
    expect(both.errors.map((e) => e.message).join(' ')).toMatch(/both finished/);
    const cancelled = checkStateSequence([ev('open_start', 0), ev('open_cancel', 1), ev('open_start', 2), ev('open_done', 3)], [{ event: 'open_start', count: 2, finish: 'open_done', cancel: 'open_cancel' }]);
    expect(cancelled.result.verdict).toBe('PASS');
    const after = checkStateSequence([ev('b', 0), ev('a', 1)], [{ event: 'a', after: 'b' }]);
    expect(after.result.verdict).toBe('PASS');
    const before = checkStateSequence([ev('a', 0), ev('b', 1)], [{ event: 'a', after: 'b' }]);
    expect(before.errors.map((e) => e.message).join(' ')).toMatch(/before "b"/);
    tracker.reset('closed');
    expect(tracker.events).toHaveLength(0);
    expect(tracker.current).toBe('closed');
  });
});

// ---------------------------------------------------------------------------
// manifest：往返、篡改、缺产物、路径穿越、未知键
// ---------------------------------------------------------------------------

function makeCaseDef(id: string): CaseDef {
  return {
    id,
    subject: { kind: 'animal', id: 'cat', geometryKey: 'cat-v1' },
    actionId: 'walk',
    view: { id: 'side', facing: 'left', zoom: 1, dpr: 2 },
    timeline: { kind: 'path', minFrames: 16, events: ['start', 'stop'] },
    seed: 7,
    adapterId: 'adapter-pet',
    dependencies: ['game-client/src/renderers/actor/pets.ts'],
    assertionIds: ['D03_TrajectoryCheck', 'D05_GroundContactCheck', 'D12_VisualReviewCheck'],
    parameters: { bounds: { minX: 0, maxX: 100, minY: 0, maxY: 100 } },
  };
}

function hashOf(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** 两个 case：一个自动过、待审阅；一个已审阅签收。产物真的落进 <root>/<caseHash>/ */
function makeRun(root: string): ReviewManifest {
  const write = (caseHash: string, rel: string, bytes: Uint8Array): ArtifactEntry => {
    const dir = join(root, caseHash);
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), bytes);
    return { id: `frame:${rel}`, kind: 'frame', path: rel, sizeBytes: bytes.byteLength, sha256: sha(bytes), frame: 0, tMs: 0, mime: 'image/png', width: 8, height: 4 };
  };
  const keyA = JSON.stringify({ id: 'a', seed: 1 });
  const keyB = JSON.stringify({ id: 'b', seed: 2 });
  const hashA = hashOf(keyA);
  const hashB = hashOf(keyB);
  const frames = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      frame: i,
      tMs: i * 16,
      events: i === 0 ? ['start'] : i === n - 1 ? ['stop'] : [],
      anchors: [{ id: 'paw', p: { x: i, y: 0, space: 'world' as const }, ownerId: 'cat', visible: true, zIndex: 1 }],
      root: { x: i * 2, y: 0, space: 'world' as const },
      state: { moving: i < n - 1 },
      artifactId: 'frame:frames/000.png',
    }));
  const base = (key: string, hash: string): CaseRunReport => ({
    caseKey: key,
    caseHash: hash,
    caseDef: makeCaseDef(hash.slice(0, 4)),
    adapterId: 'adapter-pet',
    adapterVersion: '1.0.0',
    frames: frames(4),
    assertions: [
      { id: 'D03_TrajectoryCheck', verdict: 'PASS', metric: 'trajectory_error', actual: 0, limit: 2, unit: 'world', frameIds: [] },
      { id: 'D05_GroundContactCheck', verdict: 'PASS', metric: 'support_foot_drift', actual: 0.25, limit: 1, unit: 'world', frameIds: [] },
      { id: 'D12_VisualReviewCheck', verdict: 'BLOCKED', frameIds: [], reason: 'Visual review missing' },
    ],
    artifacts: [write(hash, 'frames/000.png', pngBytes(8, 4))],
    autoVerdict: 'PASS',
    finalVerdict: 'BLOCKED',
    blockedReason: 'visual review pending',
    durationMs: 12,
    sampleMode: 'continuous',
    notes: ['fixture'],
  });
  const a = base(keyA, hashA);
  const b: CaseRunReport = {
    ...base(keyB, hashB),
    assertions: [
      { id: 'D03_TrajectoryCheck', verdict: 'PASS', metric: 'trajectory_error', actual: 0, limit: 2, unit: 'world', frameIds: [] },
      { id: 'D05_GroundContactCheck', verdict: 'PASS', metric: 'support_foot_drift', actual: 0.25, limit: 1, unit: 'world', frameIds: [] },
      { id: 'D12_VisualReviewCheck', verdict: 'PASS', frameIds: [] },
    ],
    review: { reviewer: 'tester', reviewedAt: '2026-12-15T00:00:00.000Z', verdict: 'PASS', observedFrames: [0, 1, 2, 3], observedClips: [] },
    finalVerdict: 'PASS',
    blockedReason: undefined,
  };
  delete (b as { blockedReason?: string }).blockedReason;
  return { protocolVersion: '60.2.0', policyVersion: '60.2.0', runId: 'run-1', head: 'abc', generatedAt: '2026-12-15T00:00:00.000Z', cases: [a, b] };
}

describe('U60-07 manifest: round trip, tampering, missing artefacts, traversal, unknown keys', () => {
  it('writes manifest / metrics / summary (run + per case) and reads them back with every artefact hash re-verified', () => {
    const root = tempDir('xw-dv-manifest-');
    const manifest = makeRun(root);
    expect(computeReviewStatus(manifest)).toBe('partial');
    expect(classifyCase(manifest.cases[0])).toBe('review-pending');
    expect(classifyCase(manifest.cases[1])).toBe('pass');
    expect(classifyCase({ ...manifest.cases[0], frames: [] })).toBe('not-run');
    expect(classifyCase({ ...manifest.cases[0], finalVerdict: 'FAIL' })).toBe('product-fail');
    expect(classifyCase({ ...manifest.cases[0], assertions: [{ id: 'D03_TrajectoryCheck', verdict: 'BLOCKED', frameIds: [] }] })).toBe('tool-blocked');
    const written = writeRunManifest(root, manifest, { generatedAt: '2026-12-15T01:00:00.000Z' });
    expect(written.caseDirs.get(manifest.cases[0].caseHash)).toBe(join(root, manifest.cases[0].caseHash));
    for (const file of ['manifest.json', 'metrics.json', 'summary.json']) expect(readFileSync(join(root, file), 'utf8').endsWith('\n')).toBe(true);
    const caseManifest = JSON.parse(readFileSync(join(root, manifest.cases[0].caseHash, 'manifest.json'), 'utf8'));
    expect(caseManifest.artifacts[0].path).toBe('frames/000.png');
    expect(caseManifest.frameTiming).toBeUndefined();
    const read = readRunManifest(root);
    expect(read.verifiedArtifacts).toBe(2);
    expect(read.unknownKeys).toEqual([]);
    expect(read.manifest.runId).toBe('run-1');
    expect(read.manifest.reviewStatus).toBe('partial');
    expect(read.manifest.generatedAt).toBe('2026-12-15T01:00:00.000Z');
    // run 级 manifest 里的产物路径相对 root：<caseHash>/frames/000.png
    expect(read.manifest.cases[0].artifacts[0].path).toBe(`${manifest.cases[0].caseHash}/frames/000.png`);
    expect(read.manifest.cases[0].caseKey).toBe(manifest.cases[0].caseKey);
    expect(read.manifest.cases[0].caseDef.parameters).toEqual({ bounds: { minX: 0, maxX: 100, minY: 0, maxY: 100 } });
    expect(read.metrics.cases[0].classification).toBe('review-pending');
    expect(read.metrics.cases[0].verdicts).toEqual({ auto: 'PASS', final: 'BLOCKED' });
    expect(read.metrics.cases[0].stepDistance).toEqual({ min: 2, p50: 2, p95: 2, max: 2, unit: 'world', samples: 3 });
    expect(read.metrics.cases[0].events).toEqual([{ frame: 0, tMs: 0, events: ['start'] }, { frame: 3, tMs: 48, events: ['stop'] }]);
    expect(read.metrics.cases[1].review).toEqual({ reviewer: 'tester', verdict: 'PASS', observedFrames: 4, observedClips: 0 });
    expect(read.summary.totals.byVerdict).toEqual({ PASS: 1, FAIL: 0, BLOCKED: 1, NA: 0 });
    expect(read.summary.totals.byClassification['review-pending']).toBe(1);
    expect(read.summary.coverage.subjects).toEqual(['cat']);
    expect(read.summary.coverage.facings).toEqual(['left']);
    expect(read.summary.cases[0].dir).toBe(manifest.cases[0].caseHash);
    const caseRead = readCaseManifest(join(root, manifest.cases[1].caseHash));
    expect(caseRead.artifacts[0].path).toBe('frames/000.png');
    expect(caseRead.finalVerdict).toBe('PASS');
    expect(readCaseManifest(join(root, manifest.cases[0].caseHash), { verifyArtifacts: false }).finalVerdict).toBe('BLOCKED');
    // 产物哈希不符时写入也拒绝发布
    const stale = makeRun(root);
    writeFileSync(join(root, stale.cases[0].caseHash, 'frames/000.png'), pngBytes(8, 4, 0x77));
    expect(() => writeRunManifest(root, stale)).toThrow(ManifestError);
    expect(() => writeRunManifest(root, stale, { verifyArtifacts: false })).not.toThrow();
  });

  it('rejects a tampered artefact, a missing artefact, and path traversal on read', () => {
    const root = tempDir('xw-dv-manifest-');
    writeRunManifest(root, makeRun(root));
    const framePath = join(root, readRunManifest(root).manifest.cases[0].artifacts[0].path);
    writeFileSync(framePath, pngBytes(8, 4, 0x55));
    try {
      readRunManifest(root);
      throw new Error('expected ManifestError');
    } catch (err) {
      expect(err).toBeInstanceOf(ManifestError);
      expect((err as ManifestError).problems.join(' ')).toMatch(/sha256 .* != manifest/);
    }
    // 恢复后再删文件：缺产物
    writeRunManifest(root, makeRun(root), { verifyArtifacts: false });
    rmSync(framePath);
    try {
      readRunManifest(root);
      throw new Error('expected ManifestError');
    } catch (err) {
      expect(err).toBeInstanceOf(ManifestError);
      expect((err as ManifestError).problems.join(' ')).toMatch(/file is missing/);
    }
    // 路径穿越：产物路径指向 root 之外
    writeRunManifest(root, makeRun(root), { verifyArtifacts: false });
    const file = join(root, 'manifest.json');
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as ReviewManifest;
    parsed.cases[0].artifacts[0].path = '../../etc/passwd.png';
    writeFileSync(file, JSON.stringify(parsed));
    try {
      readRunManifest(root);
      throw new Error('expected ManifestError');
    } catch (err) {
      expect(err).toBeInstanceOf(ManifestError);
      expect((err as ManifestError).problems.join(' ')).toMatch(/not a safe relative path/);
    }
    for (const bad of ['..\\x.png', '/abs.png', 'C:/x.png', 'a/../b.png', 'a//b.png', 'a/./b.png', 'trailing.']) {
      expect(() => writeRunManifest(root, { ...makeRun(root), cases: [{ ...makeRun(root).cases[0], artifacts: [{ ...makeRun(root).cases[0].artifacts[0], path: bad }] }] })).toThrow(ManifestError);
    }
    // 同一趟里同一个 case 出现两次、或两个 case 挤进同一个目录名：都不发布
    expect(() => writeRunManifest(root, { ...makeRun(root), cases: [makeRun(root).cases[0], makeRun(root).cases[0]] })).toThrow(/duplicate caseHash/);
    expect(() => writeRunManifest(root, makeRun(root), { caseDirName: () => 'same' })).toThrow(/two cases/);
    expect(() => writeRunManifest(root, makeRun(root), { caseDirName: () => '../x' })).toThrow(/safe path segment/);
    // 缩短目录名（manifest 存完整 hash）：产物已在完整 hash 的目录里，这里只验证改名后的写 / 读一致
    expect(() => writeRunManifest(root, makeRun(root), { caseDirName: (h) => h.slice(0, 12), verifyArtifacts: false })).not.toThrow();
    expect(readRunManifest(root, { verifyArtifacts: false }).summary.cases[0].dir).toBe(makeRun(root).cases[0].caseHash.slice(0, 12));
  });

  it('rejects unknown keys by default (documented policy) and reports them when allowed', () => {
    const root = tempDir('xw-dv-manifest-');
    writeRunManifest(root, makeRun(root));
    const file = join(root, 'manifest.json');
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { extra?: string; cases: Array<Record<string, unknown>> };
    parsed.extra = 'surprise';
    parsed.cases[0]!.extraCase = 'x';
    writeFileSync(file, JSON.stringify(parsed));
    try {
      readRunManifest(root);
      throw new Error('expected ManifestError');
    } catch (err) {
      expect(err).toBeInstanceOf(ManifestError);
      const text = (err as ManifestError).problems.join(' ');
      expect(text).toMatch(/manifest: unknown key "extra"/);
      expect(text).toMatch(/manifest\.cases\[0\]: unknown key "extraCase"/);
    }
    const lenient = readRunManifest(root, { allowUnknownKeys: true, verifyArtifacts: false });
    expect([...lenient.unknownKeys].sort()).toEqual(['manifest.cases[0].extraCase', 'manifest.extra']);
    // NaN 之类的坏 JSON 不能写出去；类型不对读回来拒绝
    expect(() => writeRunManifest(root, { ...makeRun(root), head: Number.NaN as unknown as string })).toThrow(ManifestError);
    // 结构错误优先报（后面的协议 / 语义检查只在结构合法时进行）：先恢复一份干净的 manifest
    writeRunManifest(root, makeRun(root));
    expect(() => readRunManifest(root, { acceptProtocolVersions: ['60.1.0'] })).toThrow(/protocolVersion "60.2.0" is not accepted/);
    expect(readRunManifest(root, { acceptProtocolVersions: ['60.2.0'] }).manifest.runId).toBe('run-1');
    const metricsFile = join(root, 'metrics.json');
    const metrics = JSON.parse(readFileSync(metricsFile, 'utf8')) as { cases: Array<{ frameCount: unknown }> };
    metrics.cases[0].frameCount = 'four';
    writeFileSync(metricsFile, JSON.stringify(metrics));
    expect(() => readRunManifest(root)).toThrow(/frameCount: expected/);
    expect(() => readRunManifest(join(root, 'nope'))).toThrow(/is missing/);
    writeRunManifest(root, makeRun(root));
    writeFileSync(join(root, 'summary.json'), '{oops');
    expect(() => readRunManifest(root)).toThrow(/not valid JSON/);
  });

  it('refuses an automatic PASS presented as the final verdict without a bound visual review', () => {
    const root = tempDir('xw-dv-manifest-');
    const run = makeRun(root);
    writeRunManifest(root, run);
    const file = join(root, 'manifest.json');
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as ReviewManifest;
    // 1) 去掉审阅记录却保留最终 PASS
    const forged = JSON.parse(JSON.stringify(parsed)) as ReviewManifest;
    delete (forged.cases[1] as { review?: unknown }).review;
    writeFileSync(file, JSON.stringify(forged));
    expect(() => readRunManifest(root, { verifyArtifacts: false })).toThrow(/without a PASS visual review/);
    // 2) 审阅看了不存在的帧
    const seen = JSON.parse(JSON.stringify(parsed)) as ReviewManifest;
    seen.cases[1].review!.observedFrames = [0, 99];
    writeFileSync(file, JSON.stringify(seen));
    expect(() => readRunManifest(root, { verifyArtifacts: false })).toThrow(/frames that do not exist: 99/);
    // 3) caseHash 不是 caseKey 的 SHA-256
    const rehashed = JSON.parse(JSON.stringify(parsed)) as ReviewManifest;
    rehashed.cases[0].caseKey = '{"id":"tampered"}';
    writeFileSync(file, JSON.stringify(rehashed));
    expect(() => readRunManifest(root, { verifyArtifacts: false })).toThrow(/caseHash is not the SHA-256 of caseKey/);
    // 4) 审阅记录的指纹和这一趟不一致
    const fp = JSON.parse(JSON.stringify(parsed)) as ReviewManifest;
    fp.inputFingerprint = 'run-fp';
    fp.cases[1].review!.inputFingerprint = 'other-fp';
    writeFileSync(file, JSON.stringify(fp));
    expect(() => readRunManifest(root, { verifyArtifacts: false })).toThrow(/not bound to this run's inputFingerprint/);
    // 5) reviewStatus 和 case 不符
    const status = JSON.parse(JSON.stringify(parsed)) as ReviewManifest;
    status.reviewStatus = 'complete';
    writeFileSync(file, JSON.stringify(status));
    expect(() => readRunManifest(root, { verifyArtifacts: false })).toThrow(/reviewStatus "complete" disagrees/);
  });
});

// ---------------------------------------------------------------------------
// adapter 合同：基类替业务 adapter 做样板
// ---------------------------------------------------------------------------

function manualClock(startMs = 0): FixedClock & { ticks: number } {
  let tMs = startMs;
  let tick = 0;
  return {
    get tMs() {
      return tMs;
    },
    get tick() {
      return tick;
    },
    get ticks() {
      return tick;
    },
    advance(ms) {
      if (!(ms >= 0)) throw new Error('negative');
      if (ms > 0) {
        tMs += ms;
        tick += 1;
      }
    },
  };
}

class CountingLabAdapter extends LabAdapterBase {
  seeks: number[] = [];
  steps = 0;
  resetCount = 0;
  disposeCount = 0;
  constructor() {
    super({
      id: 'adapter-counting-lab',
      version: '0.1.0',
      capabilities: { supportedKinds: ['entity'], supportedActions: ['count'], supportedTimelines: ['cycle'], probes: ['anchors'], modes: ['lab'] },
    });
  }
  protected async setupCase(): Promise<void> {
    this.note(`setup ${this.testCase!.id}`);
  }
  protected async startAction(actionId: string): Promise<void> {
    this.emit(`action:${actionId}`);
  }
  protected seekPhase(phase: number): void {
    this.seeks.push(phase);
    this.emit('seek');
  }
  protected override async stepFrame(dtMs: number): Promise<void> {
    this.steps += 1;
    this.emit('step');
    if (dtMs > 100) throw new Error('too big');
  }
  protected observeFrame(): FrameBody {
    const frame = this.nextFrame;
    const entry = this.hasCapture ? this.captureFrame(pngBytes(4, 4), 4, 4, { renderSeq: frame }) : null;
    return { anchors: [], state: { phase: this.seeks[this.seeks.length - 1] ?? null, captured: entry !== null }, ...(entry ? { renderSeq: frame } : {}) };
  }
  protected override async resetCase(): Promise<void> {
    this.resetCount += 1;
  }
  protected override async disposeCase(): Promise<void> {
    this.disposeCount += 1;
  }
}

class MinimalSceneAdapter extends SceneAdapterBase {
  constructor() {
    super({
      id: 'adapter-minimal-scene',
      version: '0.1.0',
      capabilities: { supportedKinds: ['entity'], supportedActions: ['go'], supportedTimelines: ['path'], probes: ['anchors'] },
    });
  }
  protected setupCase(): void {}
  protected startAction(): void {}
  protected stepFrame(): void {}
  protected observeFrame(): FrameBody {
    return { anchors: [], state: {} };
  }
}

const caseDef: CaseDef = {
  id: 'count-1',
  subject: { kind: 'entity', id: 'box', geometryKey: 'box' },
  actionId: 'count',
  view: { id: 'front', zoom: 1 },
  timeline: { kind: 'cycle', minFrames: 4 },
  seed: 1,
  adapterId: 'adapter-counting-lab',
  dependencies: [],
  assertionIds: [],
  parameters: { k: 1 },
};

describe('adapter contracts: ScenarioAdapterBase / LabAdapterBase / SceneAdapterBase', () => {
  it('declares seek / step only for hooks the business adapter wrote, and rejects mode mismatches', () => {
    const lab = new CountingLabAdapter();
    expect(typeof lab.seek).toBe('function');
    expect(typeof lab.step).toBe('function');
    expect(lab.mode).toBe('lab');
    const scene = new MinimalSceneAdapter();
    expect(scene.seek).toBeUndefined();
    expect(typeof scene.step).toBe('function');
    expect(scene.mode).toBe('scene');
    expect(() => new MinimalSceneAdapter()).not.toThrow();
    expect(
      () =>
        new (class extends SceneAdapterBase {
          constructor() {
            super({ id: 'x', version: '1', capabilities: { supportedKinds: [], supportedActions: [], supportedTimelines: [], probes: [], modes: ['lab'] } });
          }
          protected setupCase(): void {}
          protected startAction(): void {}
          protected stepFrame(): void {}
          protected observeFrame(): FrameBody {
            return { anchors: [], state: {} };
          }
        })(),
    ).toThrow(/without 'scene'/);
  });

  it('runs with the runner clock (never advances it), drains emit() into events, and binds artifactId to the saved frame', async () => {
    const adapter = new CountingLabAdapter();
    const sink = new InMemoryCaptureSink();
    const clock = manualClock();
    const notes: string[] = [];
    const ctx: RunContext = { caseKey: 'k', caseHash: 'h', outDir: tempDir('xw-dv-adapter-'), clock, rng: () => 0.42, capture: sink, note: (m) => notes.push(m), signal: new AbortController().signal };
    const paramsBefore = adapter.params;
    expect(paramsBefore).toEqual({});
    await adapter.setup(caseDef, ctx.signal, ctx);
    expect(adapter.ctx).toBe(ctx);
    expect(adapter.params).toEqual({ k: 1 });
    expect(adapter.clock).toBe(clock);
    expect(adapter.random()).toBe(0.42);
    await adapter.start('count');
    await adapter.seek!(0.5);
    const s0 = await adapter.observe();
    expect(s0.frame).toBe(0);
    expect(s0.tMs).toBe(0);
    expect(s0.events).toEqual(['action:count', 'seek']);
    expect(s0.artifactId).toBe('frame:000000');
    expect(s0.renderSeq).toBe(0);
    expect(sink.artifacts).toHaveLength(1);
    expect(sink.artifacts[0]!.frame).toBe(0);
    expect(sink.artifacts[0]!.tMs).toBe(0);
    // 连续模式由 runner 推进时钟：基类的 step 只调业务钩子，不自己 advance
    clock.advance(16);
    await adapter.step!(16);
    const s1 = await adapter.observe();
    expect(s1.frame).toBe(1);
    expect(s1.tMs).toBe(16);
    expect(s1.events).toEqual(['step']);
    expect(s1.artifactId).toBe('frame:000001');
    expect(adapter.artifacts).toHaveLength(2);
    await adapter.reset();
    await adapter.dispose();
    expect(adapter.resetCount).toBe(1);
    expect(adapter.disposeCount).toBe(1);
    expect(adapter.ctx).toBeUndefined();
    expect(notes).toEqual(['setup count-1']);
  });

  it('falls back to instance time without a ctx, never to Math.random, and reports frames without capture honestly', async () => {
    const adapter = new CountingLabAdapter();
    await adapter.setup(caseDef, new AbortController().signal);
    expect(adapter.hasCapture).toBe(false);
    expect(() => adapter.random()).toThrow(/ctx\.rng/);
    adapter.note('standalone');
    // 没有 ctx 时备注留在实例里（setupCase 的那条也在）
    expect(adapter.notes).toEqual(['setup count-1', 'standalone']);
    await adapter.start('count');
    const s0 = await adapter.observe();
    expect(s0.artifactId).toBe('none:frame:000000');
    expect(s0.state.captured).toBe(false);
    await adapter.step!(16);
    await adapter.step!(16);
    expect(adapter.nowMs).toBe(32);
    const s1 = await adapter.observe();
    expect(s1.tMs).toBe(32);
    expect(s1.artifactId).toBe('none:frame:000001');
    expect(adapter.captureFrame(pngBytes(2, 2), 1, 1)).toBeNull();
    expect(adapter.endClip('c', clipData())).toBeNull();
    expect(() => adapter.emit('')).toThrow(/empty event/);
    await expect(adapter.step!(500)).rejects.toThrow('too big');
    await adapter.dispose();
    const sink = new InMemoryCaptureSink();
    const clipAdapter = new MinimalSceneAdapter();
    await clipAdapter.setup({ ...caseDef, actionId: 'go', adapterId: 'adapter-minimal-scene' }, new AbortController().signal, {
      caseKey: 'k',
      caseHash: 'h',
      outDir: '.',
      clock: manualClock(),
      rng: () => 0,
      capture: sink,
      note: () => {},
      signal: new AbortController().signal,
    });
    clipAdapter.beginClip('go', { note: 1 });
    const video = clipAdapter.endClip('go', clipData());
    expect(video!.kind).toBe('video');
    expect(clipAdapter.artifacts.map((a) => a.kind)).toEqual(['video']);
    await clipAdapter.dispose();
  });
});
