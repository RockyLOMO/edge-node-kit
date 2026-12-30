/**
 * 60 号 §2 / §4 / §6 的端到端入口：在真实浏览器里跑一条动态视觉 case，写证据合同，出报告。
 *
 * 两种宿主、一套 case / 采集 / 断言 / 证据 / 报告：
 * - lab：动作实验室测试宿主（tests/e2e/lab，服务挂在 /lab/）。这里给 window.motionLab 一个有类型的包装（LabBridge），
 *   以及一个通用的 LabPageAdapter 基类：它只做「定相位 → 一次同步页面调用读关节 → 截图」这一条路径，业务 adapter
 *   （宠物 / 人物 / 服饰）继承它再写自己的断言参数；
 * - scene：真实游戏，走 helpers.ts 的真实操作（由场景 adapter 自己负责），本模块只负责跑 case、落证据、出报告。
 *
 * LabPageAdapter 的几条硬规则（60 号 §4 / §5）：
 * 1. 一帧的几何和画面必须来自同一次渲染提交：frame(facing, phase) 在一次同步的页面调用里返回锚点、renderSeq 和
 *    画布→屏幕矩阵；截完图再读一次 renderSeq，不是同一个数就报错，不存这一帧；
 * 2. 只读露出来的那一向视图：采集桥 anchorsOf() 已按真实计算出的 display 过滤，这里不另查 DOM，也不碰藏起来的节点；
 * 3. 固定相位帧：seek 之后页面静止，整视口截一张，局部放大对同一提交再裁一张；连续帧：真实回放中「暂停—读—截图—继续」，
 *    每帧只截一次，到达时刻用页面自己的 performance.now()，掉帧 / 重复帧由 runner 如实记录；
 * 4. 连续 case 的录像是采集桥 record() 的真实 MediaRecorder 产物：Timeline.speeds 里的 1× 是真实录像，
 *    0.25× 等慢放是用桥以 speed 真实录的第二段（不是把 1× 的视频拉长），来源写进产物 meta 和备注。
 *
 * 证据目录（和 runner 的 resolveOutDir 一致）：<outRoot>/<caseHash>/{frames,clips,frame-timing}/ + <outRoot>/{manifest,metrics,summary}.json
 * + <outRoot>/index.html（report/html.ts 的派生视图）。默认 outRoot 在 Playwright 的 test-results/<用例>/dynamic-visual 下；
 * 经 verify 跑时 runner.mjs 给 E2E_DYNAMIC_VISUAL_ROOT，证据写进稳定位置（见 defaultOutRoot），审阅记录 reviews.json 也在那里。
 *
 * 按 case 选择（60 号 §8.2）：verify 的计划经 E2E_DYNAMIC_VISUAL_PLAN 带来这一份 spec 选中的 caseHash 和分片，spec 用
 * dynamicVisualSelectionFor(specPathOf(testInfo)) 取条目、selectShard 挑出一个分片的 case、跑完用 assertShardsCoverSelection 核对
 * 「分片并集 = 计划」；没有条目（域规则整份选中，或诊断运行）= 跑 spec 的全部 case。条目里的 inputFingerprint 交给 VisualRun.open。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Page, TestInfo } from '@playwright/test';
import type { Appearance, FacingDir, Outfit } from '../../../src/core/types';
import type { LabAnchor, LabFrame, LabGaitSpec, LabLayerEvidence, LabLayerRule, LabPetObservation, LabPointNode, LabPointQuery, LabViewSpec } from '../../../src/ui/scene/movement/motionLab';
import { ALL_ASSERTIONS } from '../../dynamic-visual/assertions/index.js';
import { LabAdapterBase, type FrameBody } from '../../dynamic-visual/adapters/contracts.js';
import { PlaywrightCaptureSink, type FrameShot } from '../../dynamic-visual/capture/playwrightSink.js';
import { formatSpeed } from '../../dynamic-visual/capture/frames.js';
import {
  clipDataFromBridgeClip,
  clipIdFor,
  clipTimingSummary,
  slowMotionNote,
  type ClipTimingSummary,
  type DetailSpec,
} from '../../dynamic-visual/capture/recording.js';
import { assertCoverage } from '../../dynamic-visual/core/planner.js';
import { resolveSampleMode, runDynamicVisualCase, type RunCaseReport } from '../../dynamic-visual/core/runner.js';
import { computeCaseKey } from '../../dynamic-visual/core/registry.js';
import {
  POLICY_VERSION,
  PROTOCOL_VERSION,
  VISUAL_REVIEW_ASSERTION_ID,
  type AdapterCapabilities,
  type Anchor,
  type ArtifactEntry,
  type CaseDef,
  type ClipData,
  type ProbeResult,
  type ReviewManifest,
  type ReviewRecord,
  type ScenarioAdapter,
  type Verdict,
} from '../../dynamic-visual/core/types.js';
import { writeRunManifest } from '../../dynamic-visual/report/manifest.js';
import { buildReportView, type CaseView, type ReportViewOptions, type ReportViewResult } from '../../dynamic-visual/report/html.js';
import {
  PLAN_ENV,
  ROOT_ENV,
  SELECTION_SCHEMA,
  normalizePath,
  specKey,
  visualInputFingerprint as visualInputFingerprintOf,
  type DynamicVisualPlan,
  type RunnerSelection,
} from '../../dynamic-visual/selection.mjs';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { SUB } from '../helpers';

const runFile = promisify(execFile);

// ---------------------------------------------------------------------------
// window.motionLab 的有类型包装（Node 侧；每个方法都是一次 page.evaluate，签名和 motionLab.ts 的声明一致）
// ---------------------------------------------------------------------------

export type LabPlaybackSpeed = 1 | 0.5 | 0.25;

/** 实验室面板的真实状态（motionLab.ts 的 state()） */
export interface LabState {
  readonly who: string;
  readonly mode: string;
  readonly equipment: string;
  readonly preset: string;
  readonly speed: number;
  readonly gait: Record<string, unknown> | null;
  readonly facings: readonly FacingDir[];
}

/** frame() / read() 的一次同步读取：锚点、渲染提交号、画布→屏幕矩阵、场景 svg 的位置都出自同一次页面调用 */
export interface LabFrameRead {
  readonly frame: Omit<LabFrame, 'svg'> & { readonly svg?: string };
  /** 紧跟着 frame() 读的 renderSeq（和 frame.renderSeq 相等才算同一次提交） */
  readonly renderSeq: number;
  /** 角色画布 → CSS px 的矩阵 [a,b,c,d,e,f]（根节点里那一组 scale/translate 的 getScreenCTM）；拿不到 = null */
  readonly canvasToScreen: readonly [number, number, number, number, number, number] | null;
  /** 场景 <svg> 在页面上的位置（CSS px）；拿不到 = null */
  readonly svgRect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
  /** 读这一下时页面的 performance.now()（连续帧的到达时刻） */
  readonly nowMs: number;
  /** 任意节点的包围盒中心（桥的 marks()）：宠物躯干 / 胸这类没有关节锚点的部件 */
  readonly marks: readonly LabAnchor[];
  /** 桥的 points()：按选择器读露出来的全部节点及其参考点（服饰片 / 腿挂点）；和锚点出自同一次页面调用 */
  readonly points: readonly LabPointNode[];
  /** 桥的 petObservation()：宠物这一帧的真实 DOM 读出（爪 / 腿 / 部件锚点、抬起量、关节角、名义步距）；非宠物 / 无桥 = null */
  readonly pet: LabPetObservation | null;
}

/** 桥的 record() 交回的真实录像，已换成协议的 ClipData */
export interface LabRecording {
  readonly data: ClipData;
  readonly timing: ClipTimingSummary;
  readonly cycles: number;
  readonly speed: number;
}

export interface LabBridge {
  readonly page: Page;
  setOutfit(patch: Partial<Outfit> | null): Promise<void>;
  setAppearance(patch: Partial<Appearance>): Promise<void>;
  setWho(id: string): Promise<void>;
  setBehavior(id: string): Promise<void>;
  setMode(id: string): Promise<void>;
  setGait(spec: LabGaitSpec): Promise<void>;
  setEquipment(id: string): Promise<void>;
  setPreset(id: string): Promise<void>;
  setView(view: LabViewSpec): Promise<void>;
  setPlaying(on: boolean): Promise<void>;
  /** 暂停态确定性推进固定运动量毫秒（走 motionLab.advance 的连续 draw 分支，不依赖 rAF 墙钟）；缺省表示宿主不支持 */
  advance?(dtMs: number): Promise<void>;
  seek(p: number): Promise<void>;
  phase(): Promise<number>;
  renderSeq(): Promise<number>;
  state(): Promise<LabState>;
  svg(): Promise<string>;
  viewSvg(facing: FacingDir, box?: string): Promise<string>;
  anchors(facing: FacingDir): Promise<LabAnchor[]>;
  petObservation(facing: FacingDir): Promise<LabPetObservation | null>;
  /** D09 遮挡层证据：同一次渲染提交里的文档序、可见性、有效透明度、包围盒与重叠区像素 alpha */
  layerEvidence(facing: FacingDir, rules: readonly LabLayerRule[]): Promise<LabLayerEvidence[]>;
  marks(facing: FacingDir, selectors: readonly string[]): Promise<LabAnchor[]>;
  /** 定到某个相位，一次同步调用取这一帧：锚点 + renderSeq + 矩阵（画面和几何同一次渲染提交） */
  frame(facing: FacingDir, phase: number, box?: string, points?: LabPointQuery | null): Promise<LabFrameRead>;
  /** 实时读当前这一帧（不 seek）；pause = 读完后在同一调用里暂停回放，截图期间页面不再重绘 */
  read(facing: FacingDir, opts?: { pause?: boolean; points?: LabPointQuery | null }): Promise<LabFrameRead>;
  /** 真实连续录像（MediaRecorder）：每个动画帧都录进去，带回每帧时序 */
  record(opts?: { cycles?: number; speed?: number }): Promise<LabRecording>;
  /** 实验室面板「速度」下拉框（1 / 0.5 / 0.25）：只影响实时回放的倍速；录像倍率由 record({ speed }) 决定 */
  setPlaybackSpeed(speed: LabPlaybackSpeed): Promise<void>;
}

/** marks() 要的部件选择器：宠物侧视的躯干（.pet-torso）和正 / 背面的胸（.pet-chest）；人物没有这些节点，返回空 */
export const PET_BODY_MARKS: readonly string[] = ['.pet-torso', '.pet-chest'] as const;

type MotionLabHost = Window & { motionLab?: Record<string, (...args: unknown[]) => unknown> };
type ReadArgs = [facing: FacingDir, phase: number | null, box: string | null, pause: boolean, markSelectors: readonly string[], pointQuery: LabPointQuery | null];

/** 页面里那一次同步读取：只调用桥，不另查关节节点；矩阵取根节点里那一组的 getScreenCTM（它永远露着） */
function readFrameInPage([facing, phase, box, pause, markSelectors, pointQuery]: ReadArgs): LabFrameRead {
  const lab = (window as unknown as MotionLabHost).motionLab;
  if (!lab || typeof lab.frame !== 'function') throw new Error('window.motionLab is missing: the lab host did not mount');
  const frame =
    phase === null
      ? { facing, phase: lab.phase!() as number, q: Number.NaN, renderSeq: lab.renderSeq!() as number, anchors: lab.anchors!(facing) as LabAnchor[] }
      : (lab.frame!(facing, phase, box ?? undefined) as LabFrameRead['frame']);
  const renderSeq = lab.renderSeq!() as number;
  if (pause) lab.setPlaying!(false);
  const root = document.querySelector(`section[data-lab] :is(.room-character,.room-pet)[data-facing="${facing}"]`);
  const inner = root?.firstElementChild ?? null;
  const m = inner && typeof (inner as SVGGElement).getScreenCTM === 'function' ? (inner as SVGGElement).getScreenCTM() : null;
  const svg = root?.closest('svg') ?? null;
  const r = svg ? svg.getBoundingClientRect() : null;
  return {
    frame,
    renderSeq,
    canvasToScreen: m ? [m.a, m.b, m.c, m.d, m.e, m.f] : null,
    svgRect: r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null,
    nowMs: performance.now(),
    marks: lab.marks ? (lab.marks!(facing, markSelectors) as LabAnchor[]) : [],
    // 服饰片这类没有关节锚点的部件：和锚点同一次调用读出来（同一个 renderSeq），不另开一次求值
    points: pointQuery && lab.points ? (lab.points!(facing, pointQuery) as LabPointNode[]) : [],
    // 宠物 lane：真实 DOM 同一次调用里的宠物读出（非宠物时桥返回 null）
    pet: typeof lab.petObservation === 'function' ? (lab.petObservation(facing) as LabPetObservation | null) : null,
  };
}

export function labBridge(page: Page): LabBridge {
  const call = <T>(method: string, ...args: unknown[]): Promise<T> =>
    page.evaluate(([name, a]: [string, unknown[]]) => {
      const lab = (window as unknown as MotionLabHost).motionLab;
      if (!lab || typeof lab[name] !== 'function') throw new Error(`window.motionLab.${name} is missing`);
      return (lab[name] as (...v: unknown[]) => unknown)(...a) as T;
    }, [method, args] as [string, unknown[]]);
  const read = (facing: FacingDir, phase: number | null, box: string | null, pause: boolean, pointQuery: LabPointQuery | null = null): Promise<LabFrameRead> =>
    page.evaluate(readFrameInPage, [facing, phase, box, pause, PET_BODY_MARKS, pointQuery] as ReadArgs);
  return {
    page,
    setOutfit: (patch) => call<void>('setOutfit', patch),
    setAppearance: (patch) => call<void>('setAppearance', patch),
    setWho: (id) => call<void>('setWho', id),
    setBehavior: (id) => call<void>('setBehavior', id),
    setMode: (id) => call<void>('setMode', id),
    setGait: (spec) => call<void>('setGait', spec),
    setEquipment: (id) => call<void>('setEquipment', id),
    setPreset: (id) => call<void>('setPreset', id),
    setView: (view) => call<void>('setView', view),
    setPlaying: (on) => call<void>('setPlaying', on),
    advance: (dtMs) => call<void>('advance', dtMs),
    seek: (p) => call<void>('seek', p),
    phase: () => call<number>('phase'),
    renderSeq: () => call<number>('renderSeq'),
    state: () => call<LabState>('state'),
    svg: () => call<string>('svg'),
    viewSvg: (facing, box) => call<string>('viewSvg', facing, box),
    anchors: (facing) => call<LabAnchor[]>('anchors', facing),
    petObservation: (facing) => call<LabPetObservation | null>('petObservation', facing),
    layerEvidence: (facing, rules) => call<LabLayerEvidence[]>('layerEvidence', facing, rules),
    marks: (facing, selectors) => call<LabAnchor[]>('marks', facing, selectors),
    frame: (facing, phase, box, points) => read(facing, phase, box ?? null, false, points ?? null),
    read: (facing, opts) => read(facing, null, null, opts?.pause === true, opts?.points ?? null),
    record: async (opts) => {
      const clip = await page.evaluate(async (o) => {
        const lab = (window as unknown as MotionLabHost).motionLab;
        if (!lab || typeof lab.record !== 'function') throw new Error('window.motionLab.record is missing (MediaRecorder unavailable?)');
        const c = (await lab.record!(o ?? {})) as { mime: 'video/webm' | 'video/mp4'; bytesBase64: string; frames: Array<{ tMs: number; scheduledMs: number; seq?: number }>; nominalFps: number; fps: number; speed: number; cycles: number; startedAtMs: number; endedAtMs: number };
        // 页面求值只带得回普通数据：字节按 base64 交回 Node 侧再解
        return { mime: c.mime, bytesBase64: c.bytesBase64, frames: c.frames, nominalFps: c.nominalFps, fps: c.fps, speed: c.speed, cycles: c.cycles, startedAtMs: c.startedAtMs, endedAtMs: c.endedAtMs };
      }, opts ?? {});
      const data = clipDataFromBridgeClip(clip, `lab recording ${clip.speed}x`);
      return { data, timing: clipTimingSummary(data), cycles: clip.cycles, speed: clip.speed };
    },
    setPlaybackSpeed: (speed) => page.evaluate((s) => {
      const select = document.querySelector<HTMLSelectElement>('section[data-lab] select[aria-label="速度"]');
      if (!select) throw new Error('Motion Lab: the speed select is missing');
      if (![...select.options].some((o) => o.value === String(s))) throw new RangeError(`Motion Lab: unknown playback speed ${String(s)}`);
      select.value = String(s);
    }, speed),
  };
}

/** 保留根部署与子路径部署；自动化直接进入 60 号定帧采集，内容从游戏 dist 根加载。 */
export function labUrl(base: string = SUB): string {
  return `${base.endsWith('/') ? base : `${base}/`}lab/?mode=capture`;
}

/**
 * 打开实验室宿主，等到采集桥挂好（<html data-lab="ready">）。/lab/ 回 404 说明宿主没构建或服务没挂它（npm run build 的最后一步），
 * 直接报清楚的原因；内容加载失败时页面会把原因写在 #lab-status 里，原样抛出。
 */
export async function openLab(page: Page, opts: { base?: string; timeout?: number } = {}): Promise<LabBridge> {
  const response = await page.goto(labUrl(opts.base));
  if (response && response.status() >= 400) {
    throw new Error(`the lab host is not served at ${labUrl(opts.base)} (HTTP ${response.status()}): build it (npm run build in game-client/, which runs game-lab-build) and serve game-client/dist-lab at /lab/`);
  }
  await page.waitForFunction(() => ['ready', 'error'].includes(document.documentElement.dataset.lab ?? ''), null, { timeout: opts.timeout ?? scaledTimeout('NAVIGATION', 30_000) });
  const state = await page.evaluate(() => ({ lab: document.documentElement.dataset.lab ?? '', status: (document.getElementById('lab-status')?.textContent ?? '').trim() }));
  if (state.lab !== 'ready') throw new Error(`the lab host failed to mount: ${state.status}`);
  const bridge = labBridge(page);
  const lab = await bridge.state();
  if (!Array.isArray(lab.facings) || lab.facings.length === 0) throw new Error('the lab mounted but shows no facing');
  return bridge;
}

// ---------------------------------------------------------------------------
// 采集桥的锚点 → 协议的 Anchor[]（svg 空间 = 角色画布坐标）+ 探针结果 + 关节角
// ---------------------------------------------------------------------------

/** 桥的锚点 id 前缀按朝向带序号（pet:head / pet:head:1 / pet:head:2），按前缀认 */
const PET_PART = /^pet:(head|ears|tail|torso)(?::\d+)?$/;

export interface LabAnchorConversion {
  readonly anchors: readonly Anchor[];
  readonly probe: ProbeResult;
  /** 这一向里没露出来的锚点（display:none 的视图里的节点：桥按真实 display 过滤掉，不读它们） */
  readonly hidden: readonly string[];
}

/** 把桥读到的锚点换成协议的 Anchor[]：可见且坐标有限的进 samples；不可见的只记名字；css 位置放在 meta 里备查 */
export function labAnchorsToAnchors(read: LabFrameRead, ownerId: string, required: readonly string[] = []): LabAnchorConversion {
  const anchors: Anchor[] = [];
  const hidden: string[] = [];
  const unresolved: string[] = [];
  for (const a of read.frame.anchors) {
    const finite = Number.isFinite(a.x) && Number.isFinite(a.y);
    if (!a.visible || !finite) {
      (a.visible ? unresolved : hidden).push(a.id);
      continue;
    }
    const m = read.canvasToScreen;
    anchors.push({
      id: a.id,
      p: { x: a.x, y: a.y, space: 'svg' },
      ownerId,
      visible: true,
      meta: {
        kind: a.kind,
        ...(a.limb !== undefined ? { limb: a.limb } : {}),
        ...(a.side !== undefined ? { side: a.side } : {}),
        ...(m ? { css: [Number((m[0]! * a.x + m[2]! * a.y + m[4]!).toFixed(2)), Number((m[1]! * a.x + m[3]! * a.y + m[5]!).toFixed(2))] } : {}),
        ...(a.meta ?? {}),
      },
    });
  }
  const ids = new Set(anchors.map((a) => a.id));
  const missingRequired = required.filter((id) => !ids.has(id));
  const total = read.frame.anchors.length;
  const ok = unresolved.length === 0 && missingRequired.length === 0;
  const reasons = [
    ...unresolved.map((id) => `${id}: shown but no matrix`),
    ...missingRequired.map((id) => `${id}: required by the case but not shown in this facing`),
  ];
  return {
    anchors,
    hidden,
    probe: {
      id: 'anchors',
      verdict: ok ? 'PASS' : 'BLOCKED',
      metric: 'anchors_resolved',
      actual: anchors.length,
      limit: total,
      unit: 'anchors',
      ...(ok ? {} : { reason: reasons.join('; ') }),
    },
  };
}

/** 两个向量的夹角（度，0–180） */
function angleBetween(ax: number, ay: number, bx: number, by: number): number {
  const dot = ax * bx + ay * by;
  const len = Math.hypot(ax, ay) * Math.hypot(bx, by);
  if (!(len > 0)) return Number.NaN;
  return (Math.acos(Math.max(-1, Math.min(1, dot / len))) * 180) / Math.PI;
}

/** 相对「正下方」的有向角（度，-180–180）：atan2(dx, dy) */
function bearingDeg(dx: number, dy: number): number {
  return (Math.atan2(dx, dy) * 180) / Math.PI;
}

/**
 * 从真实锚点算关节角（探针 pose，单位度）——不是 solver 的数字：
 * 人：膝角 knee:a/b（髋-膝-踝）、大腿摆角 thigh:a/b（髋→膝相对正下方）；
 * 宠物：以躯干 / 胸的中心为参考，paw:0–3 / head / tail 的方向角，ears 相对 head 的方向角。
 * 这一向里没有的锚点不出对应的键（断言里列了却取不到 = BLOCKED，不编数）。
 */
export function labPoseAngles(anchors: readonly Anchor[], marks: readonly LabAnchor[] = []): Record<string, number> {
  const byId = new Map(anchors.map((a) => [a.id, a] as const));
  const angles: Record<string, number> = {};
  for (const limb of ['a', 'b'] as const) {
    const hip = byId.get(`leg:${limb}:hip`)?.p;
    const knee = byId.get(`leg:${limb}:knee`)?.p;
    const ankle = byId.get(`leg:${limb}:ankle`)?.p;
    if (hip && knee && ankle) {
      angles[`knee:${limb}`] = angleBetween(hip.x - knee.x, hip.y - knee.y, ankle.x - knee.x, ankle.y - knee.y);
      angles[`thigh:${limb}`] = bearingDeg(knee.x - hip.x, knee.y - hip.y);
    }
  }
  // 宠物部件（头 / 耳 / 尾 / 躯干）来自桥的 anchors，id 按朝向带序号（pet:head / pet:head:1 / pet:head:2）；
  // 侧视有 pet:torso，正 / 背面只有胸：胸的中心靠 marks('.pet-chest') 取。参考中心拿不到就不出宠物的键（不编数）
  const petPart = (name: string): { x: number; y: number } | undefined => {
    const a = anchors.find((x) => PET_PART.test(x.id) && x.id.startsWith(`pet:${name}`));
    return a ? { x: a.p.x, y: a.p.y } : undefined;
  };
  const markPoint = (selector: string): { x: number; y: number } | undefined => {
    const m = marks.find((x) => x.visible && x.meta?.selector === selector && Number.isFinite(x.x) && Number.isFinite(x.y));
    return m ? { x: m.x, y: m.y } : undefined;
  };
  const c = petPart('torso') ?? markPoint('.pet-chest');
  if (c) {
    for (const a of anchors) {
      if (!/^paw:\d+$/.test(a.id)) continue;
      angles[a.id] = bearingDeg(a.p.x - c.x, a.p.y - c.y);
    }
    const head = petPart('head');
    const tail = petPart('tail');
    if (head) angles.head = bearingDeg(head.x - c.x, head.y - c.y);
    if (tail) angles.tail = bearingDeg(tail.x - c.x, tail.y - c.y);
    const ears = petPart('ears');
    if (ears && head) angles.ears = bearingDeg(ears.x - head.x, ears.y - head.y);
  }
  return angles;
}

/** 由锚点的画布包围盒（加边距）经画布→屏幕矩阵换成 CSS px 的裁剪框；换不出来 = null */
export function labDetailSpec(read: LabFrameRead, anchors: readonly Anchor[], opts: { scale: 2 | 3; label?: string; pad?: number } ): DetailSpec | null {
  const m = read.canvasToScreen;
  if (!m || anchors.length === 0) return null;
  const pad = opts.pad ?? 16;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const a of anchors) {
    minX = Math.min(minX, a.p.x); maxX = Math.max(maxX, a.p.x);
    minY = Math.min(minY, a.p.y); maxY = Math.max(maxY, a.p.y);
  }
  minX -= pad; minY -= pad; maxX += pad; maxY += pad;
  const corners = [[minX, minY], [maxX, minY], [minX, maxY], [maxX, maxY]].map(([x, y]) => ({ x: m[0]! * x + m[2]! * y + m[4]!, y: m[1]! * x + m[3]! * y + m[5]! }));
  const xs = corners.map((c) => c.x);
  const ys = corners.map((c) => c.y);
  const rect = { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys), space: 'css-px' as const };
  if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) return null;
  return { rect, scale: opts.scale, label: opts.label ?? 'joints' };
}

// ---------------------------------------------------------------------------
// LabPageAdapter：实验室宿主上的通用 adapter 基类
// ---------------------------------------------------------------------------

/** case 的 parameters 里 LabPageAdapter 认的字段（业务 adapter 可以再加自己的） */
export interface LabCaseParameters {
  appearance?: Partial<Appearance>;
  outfit?: Partial<Outfit>;
  gait?: LabGaitSpec;
  equipment?: string;
  preset?: string;
  /** 面板「标记」：'关闭'（默认，干净画面）或 '关节与握点' */
  overlay?: string;
  /** 这一向必须露出来的锚点 id；缺任何一个 = anchors 探针 BLOCKED */
  requiredAnchors?: readonly string[];
  [key: string]: unknown;
}

/** 通用实验室 adapter 的能力声明：人 / 宠物、四个移动档、四向、循环时间轴；探针只有锚点 / 关节角 / 状态 */
export const LAB_PAGE_CAPABILITIES: AdapterCapabilities = Object.freeze<AdapterCapabilities>({
  supportedKinds: ['human', 'animal'],
  supportedActions: ['walk', 'run', 'skip', 'swim'],
  supportedFacings: ['down', 'up', 'left', 'right'],
  supportedTimelines: ['cycle'],
  probes: ['anchors', 'pose', 'state'],
  modes: ['lab'],
});

export interface LabPageAdapterOptions {
  readonly id: string;
  readonly version: string;
  readonly bridge: LabBridge;
  readonly capabilities?: AdapterCapabilities;
  /** 面板「倍率」下拉框（默认 3：人物 ~246×308 CSS px，关节看得清） */
  readonly zoom?: 1 | 2 | 3;
  /** 固定相位帧的局部无损放大倍率（默认 3）；false = 不做局部放大，只存整帧 */
  readonly detailScale?: 2 | 3 | false;
  /** 连续回放倍速（默认 0.25：截图一帧要几百毫秒，放慢回放才采得到足够的真实帧）；录像倍率不受它影响 */
  readonly playbackSpeed?: LabPlaybackSpeed;
  /**
   * 连续采样每两帧之间让真实回放走多久（真实时间，毫秒；默认 100）：截图期间页面是暂停的，回放只在两帧之间推进，
   * 所以每一帧看到的运动量 = 这个窗口 × 回放倍速（默认 100 ms × 0.25 = 25 ms 的真实运动）
   */
  readonly playbackWindowMs?: number;
  /**
   * 可选：连续几何采样改为在暂停态用桥 `advance(dtMs)` 按固定运动量毫秒推进（数值或按 actionId 分档）。
   * 不随墙钟 / IPC / 截图排队抖动改变单步运动量（D07 这类相邻帧连续性门量的就是固定步长曲线），
   * 也不改动 1×/0.25× 真实 MediaRecorder 录像；未传时保持原有真实 rAF 窗口采样。
   */
  readonly fixedMotionStepMs?: number | Readonly<Record<string, number>>;
  /** 连续 case 采样前先录真实录像：Timeline.speeds 每档一段（默认开） */
  readonly recordClips?: boolean;
  /** 每段录像的周期数（默认取 Timeline.cycles，再至少 3） */
  readonly clipCycles?: number;
}

export class LabPageAdapter extends LabAdapterBase {
  protected readonly bridge: LabBridge;
  protected readonly zoom: 1 | 2 | 3;
  protected readonly detailScale: 2 | 3 | false;
  protected readonly playbackSpeed: LabPlaybackSpeed;
  protected readonly playbackWindowMs: number;
  protected readonly fixedMotionStepMs?: number | Readonly<Record<string, number>>;
  private fixedStepMotionMs: number | null = null;
  private fixedSampleClockMs = 0;
  protected readonly recordClips: boolean;
  protected readonly clipCycles: number | undefined;
  protected sink: PlaywrightCaptureSink | null = null;
  protected read: LabFrameRead | null = null;
  protected facing: FacingDir = 'down';
  protected sampleMode: 'fixed-phase' | 'continuous' = 'fixed-phase';
  protected cycle = 0;
  private prevPhase: number | undefined;
  /** 连续采样的关键帧（D12 的审阅覆盖范围）：第 0 帧和每个周期回绕的那一帧 */
  private readonly keyFrames: number[] = [];
  private wrappedThisStep = false;
  /** 实验室里当前的主体 id（case 的 subject.id）；业务 adapter 要用它给新增的锚点标 owner */
  protected who = '';

  constructor(opts: LabPageAdapterOptions) {
    super({ id: opts.id, version: opts.version, capabilities: opts.capabilities ?? LAB_PAGE_CAPABILITIES });
    this.bridge = opts.bridge;
    this.zoom = opts.zoom ?? 3;
    this.detailScale = opts.detailScale === undefined ? 3 : opts.detailScale;
    this.playbackSpeed = opts.playbackSpeed ?? 0.25;
    this.playbackWindowMs = opts.playbackWindowMs ?? 100;
    this.fixedMotionStepMs = opts.fixedMotionStepMs;
    if (!Number.isFinite(this.playbackWindowMs) || this.playbackWindowMs < 0) throw new Error(`${opts.id}: playbackWindowMs must be a non-negative number of milliseconds`);
    this.recordClips = opts.recordClips ?? true;
    this.clipCycles = opts.clipCycles;
  }

  /** runVisualCase 在跑 case 之前把这一案的画面通道接上来（case 目录按 caseHash 定，所以只能那时候建） */
  attachSink(sink: PlaywrightCaptureSink): void {
    this.sink = sink;
  }

  get sinkAttached(): PlaywrightCaptureSink | null {
    return this.sink;
  }

  override get params(): LabCaseParameters {
    return (this.testCase?.parameters ?? {}) as LabCaseParameters;
  }

  protected async setupCase(): Promise<void> {
    const testCase = this.testCase!;
    const p = this.params;
    this.who = String(testCase.subject.id);
    this.facing = testCase.view.facing ?? 'down';
    const mode = resolveSampleMode(testCase.timeline, this);
    if ('error' in mode) throw new Error(mode.error);
    this.sampleMode = mode.mode;
    const b = this.bridge;
    await b.setWho(this.who);
    if (p.appearance) await b.setAppearance(p.appearance);
    if (p.outfit) await b.setOutfit(p.outfit);
    if (p.gait) await b.setGait(p.gait);
    if (p.equipment) await b.setEquipment(p.equipment);
    if (p.preset) await b.setPreset(p.preset);
    await b.setView({ facing: this.facing, zoom: this.zoom, focus: '全身', overlay: p.overlay ?? '关闭' });
    await b.setPlaying(false);
    const state = await b.state();
    if (!state.facings.includes(this.facing)) throw new Error(`the lab built no "${this.facing}" facing for "${this.who}" (got ${state.facings.join(', ')})`);
    this.note(`lab host: who ${state.who}, mode ${state.mode}, facing ${this.facing}, panel zoom ${this.zoom}, sample mode ${this.sampleMode}`);
  }

  protected async startAction(actionId: string): Promise<void> {
    const b = this.bridge;
    await b.setMode(actionId);
    this.cycle = 0;
    this.prevPhase = undefined;
    this.keyFrames.length = 0;
    this.wrappedThisStep = false;
    if (this.sampleMode !== 'continuous') {
      await b.setPlaying(false);
      return;
    }
    // 先录真实录像（桥自己跑 rAF 循环画进 canvas，期间不截图，免得把录像拖慢），再开始逐帧采样；
    // runner 在第一步之前先 observe() 第 0 帧：第 0 帧就是回放起点（不等窗口），之后每一步放行一个窗口再采
    if (this.recordClips) await this.recordClipsFor(actionId);
    const fixed = this.fixedStepFor(actionId);
    if (fixed !== null) {
      if (!b.advance) throw new Error(`${this.id}: bridge.advance is required for fixedMotionStepMs continuous sampling`);
      await b.setPlaying(false);
      this.fixedStepMotionMs = fixed;
      this.fixedSampleClockMs = 0;
      this.read = await b.read(this.facing, { pause: true, points: this.pointQuery() });
      const phase = this.read.frame.phase;
      this.prevPhase = phase;
      this.wrappedThisStep = false;
      this.note(
        `continuous sampling (deterministic motion step): paused throughout geometry sampling; each step calls motionLab.advance(${fixed} ms of motion) once, so every pair of consecutive samples is exactly ${fixed} ms of motion apart regardless of IPC/screenshot latency; frame 0 sits at phase ${phase.toFixed(4)}; the real-time evidence is still the 1x and 0.25x clips recorded above`,
      );
      return;
    }
    await b.setPlaybackSpeed(this.playbackSpeed);
    this.note(
      `continuous sampling: the lab plays back at ${this.playbackSpeed}x and is paused only while a frame is photographed; between two samples the real playback runs for ${this.playbackWindowMs} ms, so consecutive frames are ${(this.playbackWindowMs * this.playbackSpeed).toFixed(1)} ms of motion apart and arrive ~a screenshot apart (the runner's frame timing records that spacing honestly; the real-time evidence is the 1x clip)`,
    );
    await this.captureLiveFrame(0);
  }

  /** 解析当前 case 的固定运动量步长（毫秒）；未配置返回 null 走原墙钟窗口通道 */
  private fixedStepFor(actionId: string): number | null {
    const spec = this.fixedMotionStepMs;
    if (spec === undefined) return null;
    const v = typeof spec === 'number' ? spec : spec[actionId];
    if (v === undefined) return null;
    if (!Number.isFinite(v) || v <= 0) throw new Error(`${this.id}: fixedMotionStepMs for "${actionId}" must be a positive number of motion ms`);
    return v;
  }

  /** 固定运动量采样的一步：全程保持暂停，只推进一次固定运动量后立刻读取（无 rAF 插入，renderSeq 恒定） */
  private async captureFixedMotionFrame(stepMotionMs: number): Promise<void> {
    const b = this.bridge;
    if (!b.advance) throw new Error(`${this.id}: bridge.advance is missing`);
    await b.setPlaying(false);
    await b.advance(stepMotionMs);
    this.read = await b.read(this.facing, { pause: true, points: this.pointQuery() });
    const phase = this.read.frame.phase;
    this.wrappedThisStep = this.prevPhase !== undefined && phase < this.prevPhase - 1e-9;
    if (this.wrappedThisStep) this.cycle += 1;
    this.prevPhase = phase;
    const fps = this.testCase?.timeline.frameRate || 60;
    this.fixedSampleClockMs += 1000 / fps;
  }

  /** Timeline.speeds 每档一段真实录像：1× 原速；其余是用桥以 speed 真实录的慢放（第二段录像，不是拉长 1× 的视频） */
  protected async recordClipsFor(actionId: string): Promise<void> {
    const speeds = this.testCase!.timeline.speeds ?? [1];
    const cycles = Math.max(3, this.clipCycles ?? this.testCase!.timeline.cycles ?? 3);
    const base = clipIdFor(actionId);
    for (const speed of speeds) {
      // 1× 用动作名做 clipId；慢放是另一段真实录像（时序不同），sink 不允许挂在同一个 clipId 下，所以另起一个带倍率的 id
      const clipId = speed === 1 ? base : `${base}-${formatSpeed(speed).replace(/x$/, '')}`;
      const source = speed === 1 ? 'real-time recording' : slowMotionNote(speed, 'second-recording');
      // 先录、再登记：实测帧率 / 掉帧 / 迟到这些只有录完才知道，随 beginClip 的 meta 一起写进 frame-timing/<clipId>.json
      const rec = await this.bridge.record({ cycles, speed });
      const t = rec.timing;
      this.beginClip(clipId, { speed, cycles, source, playbackSpeedOfSampling: this.playbackSpeed, playbackWindowMsOfSampling: this.playbackWindowMs, timing: t });
      this.endClip(clipId, rec.data);
      this.note(
        `clip ${clipId}: ${t.frames} frames, nominal ${t.nominalFps} fps, measured ${t.measuredFps} fps (arrival ${t.arrivalFps} fps), dropped ${t.droppedFrames}, duplicate ${t.duplicateFrames}, late ${t.lateFrames} (max ${t.maxLateMs} ms), interval ${t.interval.min}/${t.interval.p50}/${t.interval.max} ms; ${source}`,
      );
    }
  }

  /**
   * 这一案要在同一次页面调用里顺带读出来的部件（服饰片、腿挂点这类没有关节锚点、但要按合同量距离的东西）；默认不读。
   * 业务 adapter 覆盖它：参考点和锚点必须出自同一次渲染提交，所以不能另开一次求值。
   */
  protected pointQuery(): LabPointQuery | null {
    return null;
  }

  protected override async seekPhase(phase: number): Promise<void> {
    this.read = await this.bridge.frame(this.facing, phase, undefined, this.pointQuery());
  }

  /** 连续模式的一步：放行回放一个窗口 → 在读到相位 / 关节 / renderSeq 的同一调用里暂停（截图期间不重绘） */
  protected override async stepFrame(_dtMs: number): Promise<void> {
    if (this.fixedStepMotionMs !== null) {
      await this.captureFixedMotionFrame(this.fixedStepMotionMs);
      return;
    }
    await this.captureLiveFrame(this.playbackWindowMs);
  }

  /**
   * 真实回放里采一帧：放行 → 让回放真实地走 waitMs（真实时间语义；0 = 只等到下一个动画帧）→ 同一调用里读相位 / 关节 /
   * renderSeq 并暂停。页面暂停期间运动不推进，所以两帧之间的运动量就是 waitMs × 回放倍速。周期回绕（相位变小）计一个周期。
   */
  private async captureLiveFrame(waitMs: number): Promise<void> {
    await this.bridge.setPlaying(true);
    await this.bridge.page.evaluate((ms) => new Promise<void>((done) => setTimeout(done, ms)), waitMs);
    await this.bridge.page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
    this.read = await this.bridge.read(this.facing, { pause: true, points: this.pointQuery() });
    const phase = this.read.frame.phase;
    this.wrappedThisStep = this.prevPhase !== undefined && phase < this.prevPhase - 1e-9;
    if (this.wrappedThisStep) this.cycle += 1;
    this.prevPhase = phase;
  }

  protected override async observeFrame(): Promise<FrameBody> {
    const read = this.read;
    if (!read) throw new Error(`${this.id}: observe() before a frame was read`);
    const sink = this.sink;
    if (!sink && this.hasCapture) throw new Error(`${this.id}: a capture sink is present but no PlaywrightCaptureSink was attached (run it through runVisualCase)`);
    const frame = this.nextFrame;
    const phase = read.frame.phase;
    const cycle = this.sampleMode === 'continuous' ? this.cycle : phase >= 1 ? 1 : 0;
    const continuous = this.sampleMode === 'continuous';
    if (continuous && (frame === 0 || this.wrappedThisStep)) this.keyFrames.push(frame);
    this.wrappedThisStep = false;
    const converted = labAnchorsToAnchors(read, this.who, this.params.requiredAnchors ?? []);
    const angles = labPoseAngles(converted.anchors, read.marks);
    const state = await this.bridge.state();

    let shot: FrameShot | null = null;
    if (sink && this.hasCapture) {
      const detail = this.detailScale === false ? undefined : labDetailSpec(read, converted.anchors, { scale: this.detailScale, label: 'joints' });
      shot = await sink.shootFrame({ frame, continuous, ...(detail ? { detail } : {}) });
      // 几何和画面必须是同一次渲染提交：截完图再读一次 renderSeq，变了就说明页面在中间重绘过
      const seqAfter = await this.bridge.renderSeq();
      if (seqAfter !== read.renderSeq) {
        throw new Error(`frame ${frame}: the page re-rendered between the geometry read (renderSeq ${read.renderSeq}) and the screenshot (renderSeq ${seqAfter}): picture and geometry would not be the same render`);
      }
      this.captureFrame(shot.png, shot.width, shot.height, {
        phase,
        cycle,
        renderSeq: read.renderSeq,
        viewport: { x: 0, y: 0, width: shot.width, height: shot.height, space: 'css-px' },
        ...(shot.detail ? { detail: { rect: shot.detail.rect, png: shot.detail.png, scale: shot.detail.scale, label: shot.detail.label } } : {}),
      });
    }

    return {
      phase,
      cycle,
      renderSeq: read.renderSeq,
      anchors: [...converted.anchors],
      ...(continuous ? { timing: { scheduledMs: 0, actualMs: this.fixedStepMotionMs !== null ? this.fixedSampleClockMs : read.nowMs, droppedBefore: 0 } } : {}),
      state: {
        who: state.who,
        mode: state.mode,
        facing: this.facing,
        moving: true,
        q: Number.isFinite(read.frame.q) ? read.frame.q : null,
        sampleMode: this.sampleMode,
        angles,
        probes: [converted.probe],
        hiddenAnchors: [...converted.hidden],
        // 连续 case：视觉审阅必须覆盖这些关键帧（D12 读 state.keyFrames）
        ...(continuous ? { keyFrames: [...this.keyFrames] } : {}),
        ...(shot ? { screenshot: { width: shot.width, height: shot.height, dpr: sink!.dpr, ...(shot.detail ? { detail: { label: shot.detail.label, scale: shot.detail.scale, source: shot.detail.source, rect: shot.detail.rect } } : {}) } } : {}),
      },
    };
  }

  protected override async resetCase(): Promise<void> {
    await this.bridge.setPlaying(false);
    await this.bridge.seek(0);
    this.read = null;
  }

  protected override async disposeCase(): Promise<void> {
    await this.bridge.setPlaying(false);
    this.sink = null;
  }
}

// ---------------------------------------------------------------------------
// 跑 case → 写证据合同 → 出报告
// ---------------------------------------------------------------------------

export interface VisualRunOptions {
  /** 证据根目录；不给 = testInfo.outputDir/dynamic-visual，再不行 = cwd/test-results/dynamic-visual */
  readonly outRoot?: string;
  readonly review?: ReviewRecord;
  readonly inputFingerprint?: string;
  readonly testInfo?: TestInfo;
  /** 连续采样每一步的模拟毫秒数（默认 1000 / frameRate） */
  readonly stepDtMs?: number;
  /** 单个 case 的时限（毫秒）；默认按 TEST_TOTAL 的 2/3，给收尾留余量 */
  readonly timeoutMs?: number;
  /** 不把首帧 / 联系表附到 Playwright 的用例输出里 */
  readonly noAttach?: boolean;
}

export interface VisualCaseResult {
  readonly report: RunCaseReport;
  readonly caseDir: string;
  readonly outRoot: string;
  readonly manifestPath: string;
  readonly htmlPath: string;
  readonly views: readonly CaseView[];
  readonly problems: readonly string[];
  readonly registered: boolean;
}

export interface VisualRunResult {
  readonly outRoot: string;
  readonly manifestPath: string;
  readonly htmlPath: string;
  readonly views: readonly CaseView[];
  readonly problems: readonly string[];
  readonly registered: boolean;
  readonly cases: readonly RunCaseReport[];
}

/** 这一案证据依赖的输入文件的内容指纹（依赖路径相对仓库根）；文件不存在直接报错，不静默跳过。规则在 selection.mjs（工具链复算证据绑定时用同一条） */
export async function visualInputFingerprint(dependencies: readonly string[], repoRoot: string): Promise<string> {
  return visualInputFingerprintOf(dependencies, repoRoot);
}

/** 仓库根（本文件在 game-client/tests/e2e/domains 下，往上四层） */
const repoRootOf = (): string => fileURLToPath(new URL('../../../..', import.meta.url));
const isDerived = (a: ArtifactEntry): boolean => a.kind === 'contact-sheet' || a.kind === 'trajectory' || (a.kind === 'frame-detail' && a.label === 'zoom');

// ---------------------------------------------------------------------------
// 读 verify 的计划交给这一份 spec 的选择（60 号 §8.2）：runner.mjs 把选择文件写进运行目录，路径经 E2E_DYNAMIC_VISUAL_PLAN 带过来
// ---------------------------------------------------------------------------

/**
 * 这一趟 verify 的动态视觉计划（没有 = 不是经 verify 跑的，例如单条 spec 的诊断运行：spec 跑它的全部 case）。
 * 文件读不出来、结构不对、协议和框架不一致都直接抛错：宁可这一条用例失败，不悄悄退回全量或子集。
 * 每次调用都重新读（一个 spec 只问几次，文件很小），不缓存——测试和同一进程里换计划文件的场合都要拿到当前这一份。
 */
export function dynamicVisualPlan(): DynamicVisualPlan | null {
  const file = process.env[PLAN_ENV];
  if (!file) return null;
  let parsed: DynamicVisualPlan;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8')) as DynamicVisualPlan;
  } catch (error) {
    throw new Error(`${PLAN_ENV} points to ${file} but it cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (parsed.schemaVersion !== SELECTION_SCHEMA || parsed.protocolVersion !== PROTOCOL_VERSION || parsed.policyVersion !== POLICY_VERSION || typeof parsed.artifactsRoot !== 'string' || !parsed.runners || typeof parsed.runners !== 'object') {
    throw new Error(`${PLAN_ENV} (${file}) is not a dynamic visual plan of protocol ${PROTOCOL_VERSION} / schema ${SELECTION_SCHEMA}`);
  }
  if (parsed.head !== undefined && (typeof parsed.head !== 'string' || !/^[0-9a-f]{7,64}$/i.test(parsed.head))) {
    throw new Error(`${PLAN_ENV} (${file}) has an invalid capture head`);
  }
  for (const [spec, entry] of Object.entries(parsed.runners)) {
    if (!Array.isArray(entry.cases) || !Array.isArray(entry.shards) || entry.shards.length !== entry.shardCount) throw new Error(`dynamic visual plan: runner ${spec} is malformed`);
  }
  return parsed;
}

/** 这一份 spec 的仓库相对路径（testInfo.file → game-client/tests/e2e/...） */
export function specPathOf(testInfo: Pick<TestInfo, 'file'>): string {
  return relative(repoRootOf(), testInfo.file).replaceAll('\\', '/');
}

/**
 * 这一份 spec 在计划里的条目（按仓库相对路径查）：选中了哪些 case（caseHash）、切成几片、这一趟的输入指纹。
 * 没有条目 = 计划没有按 case 选中它（它由 registry 的域规则整份选中，或者根本不是经 verify 跑的）：spec 跑全部 case。
 */
export function dynamicVisualSelectionFor(specPath: string): RunnerSelection | null {
  return dynamicVisualPlan()?.runners[normalizePath(specPath)] ?? null;
}

/**
 * 一个分片要跑的 case：在 spec 自己的全部 case 里按 caseHash 找分片点名的那些，顺序 = 分片顺序。
 * 分片点名了 spec 没定义的 case = 清单和 spec 不一致，直接报错（不能悄悄少跑）。
 */
export function selectShard(allCases: readonly CaseDef[], selection: RunnerSelection, shardIndex: number): CaseDef[] {
  const shard = selection.shards[shardIndex];
  if (!shard) throw new Error(`dynamic visual selection has ${selection.shards.length} shard(s); shard ${shardIndex} does not exist`);
  const byHash = new Map(allCases.map((c) => [computeCaseKey(c).caseHash, c] as const));
  const missing = shard.filter((hash) => !byHash.has(hash));
  if (missing.length > 0) throw new Error(`dynamic visual selection names ${missing.length} case(s) this spec does not define (caseHash ${missing.slice(0, 3).join(', ')}): regenerate game-client/tests/dynamic-visual/manifest.json`);
  return shard.map((hash) => byHash.get(hash)!);
}

/** spec 跑完的分片并集必须等于计划：少了、多了、重复都抛 CoverageError（planner 的 validateCoverage 同一条规则） */
export function assertShardsCoverSelection(allCases: readonly CaseDef[], selection: RunnerSelection, ranShards: readonly number[]): void {
  const cases = new Map(allCases.map((c) => [computeCaseKey(c).caseKey, c] as const));
  const planned = selection.cases.map((hash) => {
    const found = [...cases.values()].find((c) => computeCaseKey(c).caseHash === hash);
    if (!found) throw new Error(`dynamic visual selection names caseHash ${hash}, which this spec does not define`);
    return found;
  });
  const ran = ranShards.flatMap((index) => selectShard(allCases, selection, index));
  assertCoverage(planned, ran);
}

/** 之前（同一目录里）已经写下的 case：读回来接着积累，派生产物和 case 目录前缀都去掉，视图永远从原始证据重新派生 */
function loadExistingCases(outRoot: string): RunCaseReport[] {
  const file = join(outRoot, 'manifest.json');
  if (!existsSync(file)) return [];
  try {
    const manifest = JSON.parse(readFileSync(file, 'utf8')) as ReviewManifest & { cases: Array<RunCaseReport & { artifacts: ArtifactEntry[] }> };
    if (manifest.protocolVersion !== PROTOCOL_VERSION || !Array.isArray(manifest.cases)) return [];
    return manifest.cases.map((c): RunCaseReport => {
      const dir = c.artifacts[0]?.path.split('/')[0] ?? c.caseHash;
      return { ...c, artifacts: c.artifacts.filter((a) => !isDerived(a)).map((a) => ({ ...a, path: a.path.startsWith(`${dir}/`) ? a.path.slice(dir.length + 1) : a.path })) } as RunCaseReport;
    });
  } catch {
    // 读不回来（半截文件）就从空开始：这一次写证据合同会把它整个重写
    return [];
  }
}

export class VisualRun {
  readonly outRoot: string;
  readonly runId: string;
  readonly head: string | undefined;
  private cases: RunCaseReport[];
  private readonly fresh = new Set<string>();
  private readonly page: Page;
  private readonly inputFingerprint: string | undefined;

  private constructor(page: Page, outRoot: string, cases: RunCaseReport[], runId: string, head: string | undefined, inputFingerprint: string | undefined) {
    this.page = page;
    this.outRoot = outRoot;
    this.cases = cases;
    this.runId = runId;
    this.head = head;
    this.inputFingerprint = inputFingerprint;
  }

  static async open(page: Page, opts: Pick<VisualRunOptions, 'outRoot' | 'testInfo' | 'inputFingerprint'> = {}): Promise<VisualRun> {
    const outRoot = resolve(opts.outRoot ?? defaultOutRoot(opts.testInfo));
    mkdirSync(outRoot, { recursive: true });
    // 趟 id 用端到端这次的运行标识（playwright.config.ts 给每个进程生成，随 worker 和服务进程继承）；没有就自己起一个
    const runId = process.env.E2E_RUN_ID ?? `visual-${Date.now().toString(36)}`;
    const plannedHead = dynamicVisualPlan()?.head;
    // 受管分片统一使用计划的版本，采集期间提交相同内容不会改变这趟的证据标识。
    let head = plannedHead?.slice(0, 8);
    if (!head) {
      try {
        head = (await runFile('git', ['rev-parse', '--short', 'HEAD'], { cwd: repoRootOf() })).stdout.trim() || undefined;
      } catch {
        head = undefined;
      }
    }
    return new VisualRun(page, outRoot, loadExistingCases(outRoot), runId, head, opts.inputFingerprint);
  }

  get reports(): readonly RunCaseReport[] {
    return this.cases;
  }

  /** 跑一条 case：画面通道按 caseHash 建在证据目录下，接给 adapter，然后交给 runner */
  async runCase(testCase: CaseDef, adapter: ScenarioAdapter & { attachSink?(sink: PlaywrightCaptureSink): void }, opts: Omit<VisualRunOptions, 'outRoot' | 'testInfo' | 'noAttach'> = {}): Promise<RunCaseReport> {
    const { caseHash } = computeCaseKey(testCase);
    const caseDir = join(this.outRoot, caseHash);
    const sink = await PlaywrightCaptureSink.open(this.page, caseDir, { dpr: testCase.view.dpr });
    adapter.attachSink?.(sink);
    const timeoutMs = opts.timeoutMs ?? scaledTimeout('TEST_TOTAL', 160_000);
    // 断言表用全部十五类（D01–D12 + D13–D15）：case 的 assertionIds 挑哪些跑哪些，没登记的断言 runner 记 BLOCKED
    const report = await runDynamicVisualCase(testCase, adapter, ALL_ASSERTIONS, new AbortController().signal, {
      outRoot: this.outRoot,
      capture: sink,
      ...(opts.review ? { review: opts.review } : {}),
      ...(opts.inputFingerprint ?? this.inputFingerprint ? { inputFingerprint: opts.inputFingerprint ?? this.inputFingerprint! } : {}),
      ...(opts.stepDtMs !== undefined ? { stepDtMs: opts.stepDtMs } : {}),
      timeoutMs,
    });
    // runner 的画面通道包装只转发 saveFrame / endClip 返回的那一件（整帧、录像），局部放大和帧时序文件虽然落了盘，
    // 却没进 report.artifacts——证据合同必须列出目录里的每一个文件，所以这里换成 sink 自己记的完整清单（同一实例、写入顺序）
    const full: RunCaseReport = report.artifacts.length > 0 ? { ...report, artifacts: [...sink.artifacts] } : report;
    this.cases = this.cases.filter((c) => c.caseHash !== caseHash);
    this.cases.push(full);
    this.fresh.add(caseHash);
    return full;
  }

  /** 写证据合同（manifest / metrics / summary，逐件核对 size / sha256）→ 出报告视图 → 把首帧和联系表附到用例输出 */
  async finish(opts: Pick<VisualRunOptions, 'testInfo' | 'noAttach'> = {}): Promise<VisualRunResult> {
    const manifest: ReviewManifest = {
      protocolVersion: PROTOCOL_VERSION,
      policyVersion: POLICY_VERSION,
      runId: this.runId,
      machine: hostname(),
      ...(this.head ? { head: this.head } : {}),
      ...(this.inputFingerprint ? { inputFingerprint: this.inputFingerprint } : {}),
      generatedAt: new Date().toISOString(),
      cases: this.cases,
    };
    const written = writeRunManifest(this.outRoot, manifest, { verifyArtifacts: true, generatedAt: manifest.generatedAt });
    // 同一个证据根会被重复 finish（一条 spec 分多个分片 / 用例共用一个根，从 manifest 读回旧 case 接着积累）：
    // 旧 case 的派生产物沿用进程内视图缓存（原始与派生哈希仍逐个核对），只重新派生本次真正跑过的 case
    const view: ReportViewResult = buildReport(this.outRoot, { cacheDerived: true });
    // 用例输出只带这一条用例自己跑出来的 case 的首帧／联系表；旧分片的 case 不重复挂到后面每条用例的输出里
    if (opts.testInfo && !opts.noAttach) await attachTriageArtifacts(opts.testInfo, this.outRoot, view.views.filter((v) => this.fresh.has(v.report.caseHash)));
    return {
      outRoot: this.outRoot,
      manifestPath: written.manifestPath,
      htmlPath: view.htmlPath,
      views: view.views,
      problems: view.problems,
      registered: view.registered,
      cases: this.cases,
    };
  }
}

/**
 * 证据根目录：经 verify 跑时（runner.mjs 给了 E2E_DYNAMIC_VISUAL_ROOT）写在稳定位置 <根>/<spec 的目录名>——Playwright 的
 * test-results 每轮都会清，而采集要留给审阅和下一轮复用（60 号 §8.3 / §8.4）；平时（单条 spec 的诊断运行）照旧在
 * Playwright 的 test-results/<用例>/dynamic-visual 下。
 */
function defaultOutRoot(testInfo: TestInfo | undefined): string {
  const stable = process.env[ROOT_ENV];
  if (stable && testInfo) return join(stable, specKey(specPathOf(testInfo)));
  return testInfo ? join(testInfo.outputDir, 'dynamic-visual') : join(process.cwd(), 'test-results', 'dynamic-visual');
}

/** 报告视图只有一个调用点：report/html.ts 的 buildReportView（读 run 目录 → 联系表 / 轨迹图 / 局部放大 → index.html） */
function buildReport(outRoot: string, opts: ReportViewOptions = {}): ReportViewResult {
  return buildReportView(outRoot, opts);
}

/** 首帧和第一页联系表附到 Playwright 的用例输出里，失败时不用翻目录就能看 */
async function attachTriageArtifacts(testInfo: TestInfo, outRoot: string, views: readonly CaseView[]): Promise<void> {
  for (const view of views) {
    const id = view.report.caseDef.id.replace(/[^\w.-]+/g, '-');
    const first = view.frames[0]?.image;
    if (first && existsSync(join(outRoot, first.path))) {
      await testInfo.attach(`${id} frame 0`, { path: join(outRoot, first.path), contentType: 'image/png' });
    }
    const sheet = view.sheets[0];
    if (sheet && existsSync(join(outRoot, sheet.file))) {
      await testInfo.attach(`${id} contact sheet`, { path: join(outRoot, sheet.file), contentType: 'image/png' });
    }
  }
}

/**
 * 跑一条 case 并出报告：打开 / 复用 outRoot 下的那一趟，跑 case，写证据合同，出报告视图。
 * 同一个 outRoot 多次调用会积累 case（同一进程里直接复用，跨进程从 manifest.json 读回）。
 * 一个用例里跑一组 case 时用 VisualRun 更省：只在最后 finish 一次（报告视图每次都从全部 case 重新派生）。
 */
export async function runVisualCase(page: Page, testCase: CaseDef, adapter: ScenarioAdapter, opts: VisualRunOptions = {}): Promise<VisualCaseResult> {
  const run = await VisualRun.open(page, opts);
  const report = await run.runCase(testCase, adapter, opts);
  const result = await run.finish(opts);
  const caseDir = join(result.outRoot, report.caseHash);
  return { report, caseDir, outRoot: result.outRoot, manifestPath: result.manifestPath, htmlPath: result.htmlPath, views: result.views, problems: result.problems, registered: result.registered };
}

// ---------------------------------------------------------------------------
// 读证据（用例断言用）
// ---------------------------------------------------------------------------

export interface FrameArtifactCheck {
  readonly entry: ArtifactEntry;
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly sizeOk: boolean;
  readonly shaOk: boolean;
}

/** 逐帧核对：每一帧的 artifactId 指向本案的一件帧产物，文件存在，size 和 sha256 和 manifest 一致 */
export function checkFrameArtifacts(outRoot: string, report: RunCaseReport): FrameArtifactCheck[] {
  const dir = join(outRoot, report.caseHash);
  const byId = new Map(report.artifacts.map((a) => [a.id, a] as const));
  return report.frames.map((sample) => {
    const entry = byId.get(sample.artifactId);
    if (!entry || (entry.kind !== 'frame' && entry.kind !== 'frame-detail')) {
      throw new Error(`frame ${sample.frame}: artifactId "${sample.artifactId}" is not a frame artifact of this case`);
    }
    const path = join(dir, entry.path);
    const bytes = existsSync(path) ? new Uint8Array(readFileSync(path)) : new Uint8Array(0);
    const sha = createHash('sha256').update(bytes).digest('hex');
    return { entry, path, bytes, sizeOk: bytes.byteLength === entry.sizeBytes, shaOk: sha === entry.sha256 };
  });
}

/** 一条 case 里某一类断言的结果 */
export function assertionOf(report: RunCaseReport, id: string): RunCaseReport['assertions'][number] | undefined {
  return report.assertions.find((a) => a.id === id);
}

export { VISUAL_REVIEW_ASSERTION_ID, PROTOCOL_VERSION, repoRootOf };
export type { CaseDef, ReviewRecord, RunCaseReport, Verdict, ArtifactEntry };
