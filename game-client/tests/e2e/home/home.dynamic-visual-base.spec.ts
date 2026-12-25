/**
 * 60 号 §6 的基线：现有 main 上能跑的旧人物 / 旧宠物样例，在动作实验室测试宿主上经真实采集桥（window.motionLab）
 * 逐帧采集，完成框架验证（采集 → 几何断言 → 证据合同 → 报告视图 → 视觉审阅待办）。
 *
 * 这是一份冒烟 / 基线规格：后面的业务 lane（宠物、人物、服饰）在各自的 dynamic-visual 规格里扩成完整矩阵。
 * 每条用例是一个 case 组（一个趟目录、一份 manifest、一份报告）：
 *   - 旧玩家：正面 32 相位 + 接缝（D01 腕部连接 + D07 连续性 + D08 接缝）、右侧面 32 相位 + 接缝、
 *     右侧面真实连续 3 周期（1× 真实录像 + 0.25× 真实录的慢放，逐帧采样回放）；
 *   - 旧宠物（猫）：正面、右侧面各 32 相位 + 接缝，右侧面真实连续 3 周期。
 * 断言的是证据本身：每帧文件在、大小和 sha256 对得上、artifactId ↔ 产物成对、适用的几何检测器 PASS、
 * 没人看过所以最终结论是 BLOCKED（不是 PASS）、报告里每一帧都是相对路径且不引用任何 http(s)://。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import type { TestInfo } from '@playwright/test';
import { expect, test } from '../helpers';
import {
  VISUAL_REVIEW_ASSERTION_ID,
  LabPageAdapter,
  VisualRun,
  checkFrameArtifacts,
  openLab,
  repoRootOf,
  visualInputFingerprint,
  type CaseDef,
  type LabBridge,
  type RunCaseReport,
  type VisualRunResult,
} from '../domains/dynamicVisual';

// 实验室宿主不登录、不装声音包快速缓存：它不碰账号、不碰存档，只挂真实的 mountMotionLab
test.use({ testAccount: false, fastVoicePack: false });

const ADAPTER_ID = 'lab.page';
const ADAPTER_VERSION = '60.2.0';
const PHASES = 32;
/** 一个 case 组 = 2 个固定相位 case（各 33 帧）+ 1 个连续 case（两段真实录像 + 逐帧采样）+ 报告视图；单条用例 180 秒（未缩放，按 TEST_TOTAL 走倍率） */
test.setTimeout(scaledTimeout('TEST_TOTAL', 180_000));

/** 这些文件一改，基线证据就失效：motionLab 是采集桥，其余是人物 / 宠物画面和步态的真实实现 */
const DEPENDENCIES = [
  'game-client/src/ui/scene/movement/motionLab.ts',
  'game-client/src/ui/scene/actor/actorGaitRig.ts',
  'game-client/src/ui/scene/actor/animalRig.ts',
  'game-client/src/renderers/actor/character.ts',
  'game-client/src/renderers/actor/limbs.ts',
  'game-client/src/renderers/actor/pets.ts',
  'game-client/src/core/scene/movement/actorMotion.ts',
  'game-client/src/core/scene/movement/gait.ts',
  'game-client/src/core/scene/actor/petSpecies.ts',
  'game-client/tests/e2e/lab/entry.ts',
] as const;

const HUMAN_ANGLES = ['knee:a', 'knee:b', 'thigh:a', 'thigh:b'] as const;
const PET_ANGLES = ['paw:0', 'paw:1', 'paw:2', 'paw:3', 'head', 'tail', 'ears'] as const;
type BaselineFacing = 'down' | 'right';

function labView(facing: BaselineFacing): CaseDef['view'] {
  // 实验室没有相机和世界坐标：锚点都在角色画布（svg）空间（zoom 1）；dpr 2 = iPad 横屏的设备像素
  return { id: `lab-${facing}-z3`, facing, zoom: 1, sceneId: 'motion-lab', dpr: 2 };
}

/** 旧玩家的固定相位 case；正面另有 D01：前臂末端（arm:a/b:wrist）和手掌层（hand:right/left:wrist）必须重合 */
function playerFixedCase(facing: BaselineFacing): CaseDef {
  const front = facing === 'down';
  return {
    id: `lab.baseline.player.walk.${facing}`,
    subject: { kind: 'human', id: 'player', geometryKey: 'motion-lab-player-default-look', tags: ['motion-lab', 'baseline', 'human'] },
    actionId: 'walk',
    view: labView(facing),
    timeline: { kind: 'cycle', phases: PHASES, minFrames: PHASES + 1, seamCheck: true, sampleMode: 'fixed-phase' },
    seed: 60,
    adapterId: ADAPTER_ID,
    dependencies: [...DEPENDENCIES],
    assertionIds: [...(front ? ['D01_ConnectionCheck'] : []), 'D07_MotionContinuityCheck', 'D08_CycleSeamCheck', VISUAL_REVIEW_ASSERTION_ID],
    parameters: {
      angleKeys: [...HUMAN_ANGLES],
      maxDeltaDeg: 35,
      maxSeamDeg: 3,
      labZoom: 3,
      requiredAnchors: ['leg:a:hip', 'leg:a:knee', 'leg:a:ankle', 'leg:b:hip', 'leg:b:knee', 'leg:b:ankle', 'head:center', 'hand:left:wrist', 'hand:right:wrist', ...(front ? ['arm:a:wrist', 'arm:b:wrist'] : [])],
      // 正面画面里画布左侧（arm:a）是角色的右手、右侧是左手：手掌层挂在各自前臂末端，间隙 ≤ 0.5 画布单位
      ...(front
        ? {
            connections: [
              { parentAnchorId: 'arm:a:wrist', childAnchorId: 'hand:right:wrist', maxDist: 0.5, space: 'svg' },
              { parentAnchorId: 'arm:b:wrist', childAnchorId: 'hand:left:wrist', maxDist: 0.5, space: 'svg' },
            ],
          }
        : {}),
    },
  };
}

/** 旧宠物（猫）的固定相位 case */
function petFixedCase(facing: BaselineFacing): CaseDef {
  return {
    id: `lab.baseline.cat.walk.${facing}`,
    subject: { kind: 'animal', id: 'cat', geometryKey: 'pet-art-100-jointedfeet-v1', tags: ['motion-lab', 'baseline', 'pet', 'cat'] },
    actionId: 'walk',
    view: labView(facing),
    timeline: { kind: 'cycle', phases: PHASES, minFrames: PHASES + 1, seamCheck: true, sampleMode: 'fixed-phase' },
    seed: 60,
    adapterId: ADAPTER_ID,
    dependencies: [...DEPENDENCIES],
    assertionIds: ['D07_MotionContinuityCheck', 'D08_CycleSeamCheck', VISUAL_REVIEW_ASSERTION_ID],
    parameters: {
      angleKeys: [...PET_ANGLES],
      maxDeltaDeg: 35,
      maxSeamDeg: 3,
      labZoom: 3,
      requiredAnchors: ['paw:0', 'paw:1', 'paw:2', 'paw:3'],
    },
  };
}

/** 真实连续 3 周期：1× 真实录像 + 0.25× 真实录的慢放，逐帧采样回放（D12 要求看过每一档倍率的录像） */
function continuousCase(kind: 'player' | 'cat'): CaseDef {
  const human = kind === 'player';
  return {
    id: `lab.baseline.${kind}.walk.right.continuous`,
    subject: human
      ? { kind: 'human', id: 'player', geometryKey: 'motion-lab-player-default-look', tags: ['motion-lab', 'baseline', 'human', 'continuous'] }
      : { kind: 'animal', id: 'cat', geometryKey: 'pet-art-100-jointedfeet-v1', tags: ['motion-lab', 'baseline', 'pet', 'cat', 'continuous'] },
    actionId: 'walk',
    view: labView('right'),
    // 连续循环的帧数由周期数决定（runner 采满 3 个完整周期才停），minFrames 只是下限；接缝不是连续采样的对象
    timeline: { kind: 'cycle', cycles: 3, speeds: [1, 0.25], minFrames: 1, seamCheck: false, sampleMode: 'continuous', frameRate: 60 },
    seed: 60,
    adapterId: ADAPTER_ID,
    dependencies: [...DEPENDENCIES],
    // 连续采样每帧之间隔好几个真实动画帧，角度变化按周期内可能的最大变化放宽到 60°；接缝由固定相位 case 判
    assertionIds: ['D07_MotionContinuityCheck', VISUAL_REVIEW_ASSERTION_ID],
    parameters: { angleKeys: [...(human ? HUMAN_ANGLES : PET_ANGLES)], maxDeltaDeg: 60, labZoom: 3 },
  };
}

// ---------------------------------------------------------------------------
// 证据本身的断言
// ---------------------------------------------------------------------------

interface ClipTimingFile {
  readonly clipId: string;
  readonly nominalFps: number;
  readonly frameCount: number;
  readonly dropped: number;
  readonly meta?: Record<string, unknown>;
}

/** 每一帧：artifactId 指向本案的帧产物、文件在、大小和 sha256 一致、产物上的帧号 / 时刻 / 渲染提交号和采样一致；每帧都有局部放大 */
function expectEveryFrameIsReal(outRoot: string, report: RunCaseReport): void {
  const expected = report.caseDef.timeline.sampleMode === 'continuous' ? 1 : PHASES + 1;
  expect(report.frames.length, `${report.caseDef.id}: 采样帧数`).toBeGreaterThanOrEqual(expected);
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
  // 固定相位：每个相位各是一次渲染提交（runner 已核过，这里再看一眼证据里的 renderSeq 确实互不相同）
  if (report.sampleMode === 'fixed-phase') {
    const seqs = report.frames.map((f) => f.renderSeq);
    expect(new Set(seqs).size, '每个相位的 renderSeq 应互不相同').toBe(seqs.length);
  } else {
    expect(report.frameTiming, '连续采样应有帧时序汇总').toBeDefined();
    expect(report.frameTiming!.recordedFrames, '帧时序汇总的帧数').toBe(report.frames.length);
  }
  // 局部放大是附加产物：每一帧都有一张 ×3
  const details = report.artifacts.filter((a) => a.kind === 'frame-detail');
  expect(details.length, '局部放大的件数').toBe(report.frames.length);
  for (const d of details) {
    const bytes = readFileSync(join(outRoot, report.caseHash, d.path));
    expect(bytes.byteLength, `局部放大 ${d.path} 的大小`).toBe(d.sizeBytes);
    expect(d.scale, '局部放大倍率').toBe(3);
    expect(d.frame, '局部放大属于哪一帧').toBeDefined();
  }
}

/** 适用的几何检测器 PASS；没人看过 → D12 BLOCKED、最终结论 BLOCKED 且原因写明等待视觉审阅 */
function expectVerdicts(report: RunCaseReport): void {
  const automatic = report.assertions.filter((a) => a.id !== VISUAL_REVIEW_ASSERTION_ID);
  expect(automatic.length, `${report.caseDef.id}: 自动检测器的数量`).toBeGreaterThan(0);
  for (const a of automatic) {
    expect(a.id, `${report.caseDef.id}: 不应出现 runner 的事件覆盖检查`).not.toBe('Runner_EventCoverage');
    expect(a.verdict, `${report.caseDef.id}: ${a.id} ${a.reason ?? ''}`).toBe('PASS');
    expect(Number.isFinite(a.actual), `${report.caseDef.id}: ${a.id} 应给出实测值`).toBe(true);
  }
  expect(report.autoVerdict, `${report.caseDef.id}: 自动层结论`).toBe('PASS');
  const review = report.assertions.find((a) => a.id === VISUAL_REVIEW_ASSERTION_ID);
  expect(review?.verdict, '没人看过：D12 必须是 BLOCKED').toBe('BLOCKED');
  expect(review?.reason ?? '', 'D12 的原因').toContain('visual review pending');
  expect(report.finalVerdict, '自动 PASS 不是最终 PASS').toBe('BLOCKED');
  expect(report.blockedReason ?? '', '最终结论的原因').toContain('visual review pending');
  expect(report.review, '不应伪造审阅记录').toBeUndefined();
}

/** 报告里每一帧都按相对路径引用，而且不引用任何 http(s):// 或根路径资源；派生产物已登记、联系表 / 原图都能读 */
function expectReportHtml(result: VisualRunResult, reports: readonly RunCaseReport[]): void {
  const html = readFileSync(result.htmlPath, 'utf8');
  for (const report of reports) {
    for (const a of report.artifacts.filter((x) => x.kind === 'frame')) {
      const rel = `${report.caseHash}/${a.path}`;
      expect(html.includes(rel), `报告应按相对路径引用 ${rel}`).toBe(true);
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

/** 连续 case 的真实录像：1× 和 0.25× 各一段 webm，帧时序逐帧保留、标称 60 如实、掉帧如实 */
function expectRealClips(outRoot: string, report: RunCaseReport): ClipTimingFile[] {
  const clips = report.artifacts.filter((a) => a.kind === 'video');
  expect(clips.map((c) => c.speed).sort(), '真实录像：1× 和 0.25× 各一段').toEqual([0.25, 1]);
  for (const c of clips) {
    expect(c.mime, `${c.id} 的容器`).toBe('video/webm');
    expect(c.fps, `${c.id} 的标称帧率`).toBe(60);
    const bytes = readFileSync(join(outRoot, report.caseHash, c.path));
    expect(bytes.byteLength, `${c.id} 的文件大小`).toBe(c.sizeBytes);
    expect([...bytes.subarray(0, 4)], `${c.id} 应是 webm（EBML 头）`).toEqual([0x1a, 0x45, 0xdf, 0xa3]);
  }
  const timings = report.artifacts.filter((a) => a.kind === 'frame-timing').map((a) => JSON.parse(readFileSync(join(outRoot, report.caseHash, a.path), 'utf8')) as ClipTimingFile);
  expect(timings.map((t) => t.clipId).sort(), '每段录像一份帧时序').toEqual(report.artifacts.filter((a) => a.kind === 'video').map((a) => a.clipId!).sort());
  for (const t of timings) {
    expect(t.nominalFps, `${t.clipId}: 标称帧率如实记录`).toBe(60);
    expect(t.frameCount, `${t.clipId}: 录像帧时序逐帧保留`).toBeGreaterThan(60);
  }
  const slow = timings.find((t) => t.clipId.endsWith('-0.25'));
  expect(slow, '慢放那一段的帧时序').toBeDefined();
  expect(String(slow?.meta?.source ?? ''), '慢放的来源要写明是用桥真实录的第二段').toContain('second real recording');
  return timings;
}

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------

async function runBaselineGroup(page: import('@playwright/test').Page, testInfo: TestInfo, label: string, cases: CaseDef[]): Promise<void> {
  const bridge: LabBridge = await openLab(page);
  const run = await VisualRun.open(page, { testInfo, inputFingerprint: await visualInputFingerprint(DEPENDENCIES, repoRootOf()) });
  const adapter = new LabPageAdapter({ id: ADAPTER_ID, version: ADAPTER_VERSION, bridge });
  const started = Date.now();
  const reports: RunCaseReport[] = [];
  const lines: string[] = [];
  for (const testCase of cases) {
    const report = await run.runCase(testCase, adapter);
    expect(report.frames.length, `${testCase.id}: 采样帧数（阻塞原因：${report.blockedReason ?? '无'}）`).toBeGreaterThan(0);
    reports.push(report);
    const clips = report.artifacts.filter((a) => a.kind === 'video');
    lines.push(`${testCase.id}: ${report.frames.length} frames in ${report.durationMs} ms${clips.length ? `, clips ${clips.map((c) => `${c.id} ${c.sizeBytes} B`).join(' + ')}` : ''}`);
    for (const note of report.notes ?? []) if (note.startsWith('clip ')) lines.push(`  ${testCase.id} ${note}`);
    await testInfo.attach(`${testCase.id} capture`, {
      body: Buffer.from(JSON.stringify({ caseId: testCase.id, caseHash: report.caseHash, frames: report.frames.length, captureMs: report.durationMs, frameTiming: report.frameTiming ?? null, clips: clips.map((c) => ({ id: c.id, path: c.path, bytes: c.sizeBytes, speed: c.speed, fps: c.fps })), notes: report.notes ?? [] }, null, 2)),
      contentType: 'application/json',
    });
  }
  const result = await run.finish({ testInfo });
  for (const report of reports) {
    expectEveryFrameIsReal(result.outRoot, report);
    expectVerdicts(report);
  }
  expectReportHtml(result, reports);
  const continuous = reports.find((r) => r.sampleMode === 'continuous');
  if (continuous) {
    const timings = expectRealClips(result.outRoot, continuous);
    for (const t of timings) lines.push(`  ${continuous.caseDef.id} frame-timing ${t.clipId}: ${t.frameCount} frames, nominal ${t.nominalFps} fps, dropped ${t.dropped}`);
  }
  const bytes = reports.reduce((sum, r) => sum + r.artifacts.reduce((s, a) => s + a.sizeBytes, 0), 0);
  console.log(`[dynamic-visual] ${label}: ${lines.join('\n[dynamic-visual]   ')}\n[dynamic-visual]   total ${Date.now() - started} ms, ${(bytes / 1024 / 1024).toFixed(1)} MiB of artefacts, report ${result.htmlPath}`);
}

test.describe('60 号 §6 动作实验室基线：旧人物、旧宠物经真实采集桥逐帧采集', () => {
  test('旧玩家：正面 / 右侧面 32 相位 + 接缝，右侧面真实连续 3 周期 @motion-lab', async ({ page }, testInfo) => {
    await runBaselineGroup(page, testInfo, 'player', [playerFixedCase('down'), playerFixedCase('right'), continuousCase('player')]);
  });

  test('旧宠物（猫）：正面 / 右侧面 32 相位 + 接缝，右侧面真实连续 3 周期 @motion-lab', async ({ page }, testInfo) => {
    await runBaselineGroup(page, testInfo, 'cat', [petFixedCase('down'), petFixedCase('right'), continuousCase('cat')]);
  });
});
