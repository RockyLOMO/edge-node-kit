import type {
  Anchor,
  AssertionContext,
  AssertionFn,
  AssertionResult,
  Facing,
  Point,
  ProbeResult,
  Space,
} from '../core/types.js';
import { shortestAngleDeltaDeg } from './angles.js';
import { D13_GarmentAttachmentCheck, D13_ID } from './attachment.js';
import { D14_CoordinationCheck, D14_ID } from './continuity.js';
import { D15_ID, D15_SupportWindowsCheck } from './ground.js';

export { shortestAngleDeltaDeg } from './angles.js';
export { D13_GarmentAttachmentCheck, D13_ID, type GarmentBindingSpec } from './attachment.js';
export { D14_CoordinationCheck, D14_ID, type AntiPhasePair, type CoordinationParameters, type LagChain } from './continuity.js';
export { D15_ID, D15_SupportWindowsCheck, type SupportWindowsParameters } from './ground.js';

// ---------------------------------------------------------------------------
// 探针需求：每条断言从 FrameSample 的哪些测量输入取数。adapter 必须在 capabilities.probes 里声明这些 id，
// 否则 runner / registry 直接 BLOCKED（缺必要能力不能默认 PASS）。探针本身的实现在 probes/*，这里只认 id。
//   anchors   锚点坐标（Anchor[]：关节、握点、足爪……）
//   trajectory 根位移与计划/实际轨迹（root / trace / plannedTrace）
//   collision 碰撞与残余穿透（state.penetration / state.collisions）
//   contact   支撑接触窗：哪些足/爪在支撑、接触起止（state.grounded / state.groundedFeet）
//   bones     三维骨段：锚点 meta.z 与真实 rest 长度
//   pose      每帧关节角度（state.angles）
//   layers    可见层证据：zIndex、anchor.visible / meta.alpha / meta.pixelCoverage、像素探针结果（state.probes）
//   state     状态机事件与运动标志（events、state.moving / state.jogging / state.moveTimeMs）
// ---------------------------------------------------------------------------
export const PROBE_IDS = ['anchors', 'trajectory', 'collision', 'contact', 'bones', 'pose', 'layers', 'state'] as const;
export type ProbeId = (typeof PROBE_IDS)[number];

export const ASSERTION_PROBES: ReadonlyMap<string, readonly ProbeId[]> = new Map<string, readonly ProbeId[]>([
  ['D01_ConnectionCheck', ['anchors']],
  ['D02_AttachmentCheck', ['anchors']],
  ['D03_TrajectoryCheck', ['trajectory']],
  ['D04_CollisionCheck', ['collision']],
  ['D05_GroundContactCheck', ['contact']],
  ['D06_BoneLengthCheck', ['bones']],
  ['D07_MotionContinuityCheck', ['pose']],
  ['D08_CycleSeamCheck', ['pose']],
  ['D09_OcclusionCheck', ['layers']],
  ['D10_SpeedSyncCheck', ['trajectory', 'state']],
  ['D11_StateTransitionCheck', ['state']],
  ['D12_VisualReviewCheck', []],
  // 60 号 §5 缺口扩展（服饰逐帧附着 / 整体运动协调 / 每脚每窗支撑结构）
  [D13_ID, ['anchors']],
  [D14_ID, ['pose']],
  [D15_ID, ['anchors', 'contact']],
]);

export function distance2D(a: Point, b: Point): number {
  if (a.space !== b.space) return Number.NaN;
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function findAnchor(anchors: readonly Anchor[], id: string): Anchor | undefined {
  return anchors.find((a) => a.id === id);
}

function block(id: string, reason: string, extra: Partial<AssertionResult> = {}): AssertionResult {
  return { id, verdict: 'BLOCKED', frameIds: [], reason, ...extra };
}

// ---------------------------------------------------------------------------
// D01: ConnectionCheck (parent-child joint gap <= 0.5 SVG unit)
// ---------------------------------------------------------------------------
export interface ConnectionSpec {
  parentAnchorId: string;
  childAnchorId: string;
  maxDist?: number;
  space?: Space;
}

export const D01_ConnectionCheck: AssertionFn = (ctx: AssertionContext): AssertionResult => {
  const id = 'D01_ConnectionCheck';
  const specs = ctx.testCase.parameters.connections as readonly ConnectionSpec[] | undefined;
  if (!Array.isArray(specs) || specs.length === 0 || ctx.samples.length === 0) {
    return block(id, 'Missing connections spec or samples');
  }

  let maxActual = 0;
  let effectiveLimit = 0.5;
  const failFrames: number[] = [];
  let missingAnchorFrame: number | undefined;
  let spaceMismatchFrame: number | undefined;

  for (const sample of ctx.samples) {
    for (const spec of specs) {
      const limit = spec.maxDist ?? 0.5;
      effectiveLimit = limit;
      const parent = findAnchor(sample.anchors, spec.parentAnchorId);
      const child = findAnchor(sample.anchors, spec.childAnchorId);
      if (!parent || !child) {
        missingAnchorFrame = sample.frame;
        continue;
      }
      if (parent.p.space !== child.p.space || (spec.space && parent.p.space !== spec.space)) {
        spaceMismatchFrame = sample.frame;
        continue;
      }
      const d = distance2D(parent.p, child.p);
      if (d > maxActual) maxActual = d;
      if (d > limit && !failFrames.includes(sample.frame)) {
        failFrames.push(sample.frame);
      }
    }
  }

  if (spaceMismatchFrame !== undefined) {
    return {
      id,
      verdict: 'FAIL',
      metric: 'joint_gap',
      unit: 'svg',
      frameIds: [spaceMismatchFrame],
      reason: `Coordinate space mismatch at frame ${spaceMismatchFrame}`,
    };
  }
  if (missingAnchorFrame !== undefined) {
    return block(id, `Missing required connection anchor at frame ${missingAnchorFrame}`, {
      metric: 'joint_gap',
      unit: 'svg',
      frameIds: [missingAnchorFrame],
    });
  }

  return {
    id,
    verdict: failFrames.length > 0 ? 'FAIL' : 'PASS',
    metric: 'joint_gap',
    actual: Number(maxActual.toFixed(4)),
    limit: effectiveLimit,
    unit: 'svg',
    frameIds: failFrames,
    reason: failFrames.length > 0 ? `Joint gap ${maxActual.toFixed(3)} exceeded ${effectiveLimit}` : undefined,
  };
};

// ---------------------------------------------------------------------------
// D02: AttachmentCheck (held item static <= 1.0 / moving <= 1.5 SVG unit)
// ---------------------------------------------------------------------------
export interface AttachmentSpec {
  parentAnchorId: string;
  itemAnchorId: string;
  staticMaxDist?: number;
  movingMaxDist?: number;
}

export const D02_AttachmentCheck: AssertionFn = (ctx: AssertionContext): AssertionResult => {
  const id = 'D02_AttachmentCheck';
  const specs = ctx.testCase.parameters.attachments as readonly AttachmentSpec[] | undefined;
  if (!Array.isArray(specs) || specs.length === 0 || ctx.samples.length === 0) {
    return block(id, 'Missing attachments spec or samples');
  }

  let maxActual = 0;
  let lastLimit = 1.0;
  const failFrames: number[] = [];
  let missingFrame: number | undefined;

  for (const sample of ctx.samples) {
    const isMoving = Boolean(sample.state.moving);
    for (const spec of specs) {
      const limit = isMoving ? (spec.movingMaxDist ?? 1.5) : (spec.staticMaxDist ?? 1.0);
      lastLimit = limit;
      const parent = findAnchor(sample.anchors, spec.parentAnchorId);
      const item = findAnchor(sample.anchors, spec.itemAnchorId);
      if (!parent || !item) {
        missingFrame = sample.frame;
        continue;
      }
      const d = distance2D(parent.p, item.p);
      if (!Number.isFinite(d)) {
        failFrames.push(sample.frame);
        continue;
      }
      if (d > maxActual) maxActual = d;
      if (d > limit && !failFrames.includes(sample.frame)) {
        failFrames.push(sample.frame);
      }
    }
  }

  if (missingFrame !== undefined) {
    return block(id, `Missing attachment anchor at frame ${missingFrame}`, {
      metric: 'attachment_gap',
      unit: 'svg',
      frameIds: [missingFrame],
    });
  }

  return {
    id,
    verdict: failFrames.length > 0 ? 'FAIL' : 'PASS',
    metric: 'attachment_gap',
    actual: Number(maxActual.toFixed(4)),
    limit: lastLimit,
    unit: 'svg',
    frameIds: failFrames,
    reason: failFrames.length > 0 ? `Attachment gap ${maxActual.toFixed(3)} exceeded limit ${lastLimit}` : undefined,
  };
};

// ---------------------------------------------------------------------------
// D03: TrajectoryCheck (no unmotivated teleport / out-of-bounds / deviation)
// 计划轨迹按时间对齐，不按数组下标：plannedTrace 的每个点配 state.plannedTraceTMs（同一长度、非递减），
// 实际帧用 tMs 在计划点之间线性插值；计划比实际短的，超出部分夹到最后一个计划点（终点）。
// ---------------------------------------------------------------------------
export interface TrajectoryBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/** 在带时间轴的折线上取 tMs 时刻的位置（两端夹紧；times 必须非递减） */
export function pointAtTime(points: readonly Point[], times: readonly number[], tMs: number): Point {
  if (tMs <= times[0]) return points[0];
  const last = times.length - 1;
  if (tMs >= times[last]) return points[last];
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= tMs) lo = mid;
    else hi = mid;
  }
  const span = times[hi] - times[lo];
  const r = span > 0 ? (tMs - times[lo]) / span : 0;
  const a = points[lo];
  const b = points[hi];
  return { x: a.x + (b.x - a.x) * r, y: a.y + (b.y - a.y) * r, space: a.space };
}

export const D03_TrajectoryCheck: AssertionFn = (ctx: AssertionContext): AssertionResult => {
  const id = 'D03_TrajectoryCheck';
  if (ctx.samples.length === 0) {
    return block(id, 'No samples');
  }

  const maxStepDist = (ctx.testCase.parameters.maxStepDist as number | undefined) ?? 20;
  const maxDeviation = (ctx.testCase.parameters.maxDeviation as number | undefined) ?? 2.0;
  const bounds = ctx.testCase.parameters.bounds as TrajectoryBounds | undefined;

  let hasRoot = false;
  let maxActual = 0;
  const failFrames: number[] = [];
  let failReason: string | undefined;

  for (let i = 0; i < ctx.samples.length; i++) {
    const sample = ctx.samples[i];
    const root = sample.root;
    if (!root) continue;
    hasRoot = true;

    if (bounds) {
      if (root.x < bounds.minX || root.x > bounds.maxX || root.y < bounds.minY || root.y > bounds.maxY) {
        failFrames.push(sample.frame);
        failReason = `Trajectory out of bounds at frame ${sample.frame}`;
      }
    }

    if (i > 0 && ctx.samples[i - 1].root && !sample.events.includes('teleport')) {
      const stepDist = distance2D(ctx.samples[i - 1].root!, root);
      if (!Number.isFinite(stepDist) || stepDist > maxStepDist) {
        if (!failFrames.includes(sample.frame)) failFrames.push(sample.frame);
        if (Number.isFinite(stepDist) && stepDist > maxActual) maxActual = stepDist;
        failReason = `Unexpected jump ${stepDist.toFixed(3)} > ${maxStepDist} at frame ${sample.frame}`;
      }
    }

    if (sample.plannedTrace && sample.plannedTrace.length > 0) {
      const times = sample.state.plannedTraceTMs as readonly number[] | undefined;
      if (
        !Array.isArray(times) ||
        times.length !== sample.plannedTrace.length ||
        times.some((t, k) => !Number.isFinite(t) || (k > 0 && t < times[k - 1]))
      ) {
        return block(id, `Planned trace at frame ${sample.frame} has no time axis: supply state.plannedTraceTMs (one finite, non-decreasing entry per planned point)`, {
          metric: 'trajectory_error',
          unit: root.space,
          frameIds: [sample.frame],
        });
      }
      const planned = pointAtTime(sample.plannedTrace, times, sample.tMs);
      if (planned.space !== root.space) {
        failFrames.push(sample.frame);
        failReason = `Planned trace space "${planned.space}" differs from root space "${root.space}" at frame ${sample.frame}`;
        continue;
      }
      const dev = distance2D(planned, root);
      if (Number.isFinite(dev) && dev > maxActual) maxActual = dev;
      if (!Number.isFinite(dev) || dev > maxDeviation) {
        if (!failFrames.includes(sample.frame)) failFrames.push(sample.frame);
        failReason = `Planned vs actual deviation ${dev.toFixed(3)} > ${maxDeviation} at frame ${sample.frame}`;
      }
    }
  }

  if (!hasRoot) {
    return block(id, 'Missing root trajectory samples');
  }

  return {
    id,
    verdict: failFrames.length > 0 ? 'FAIL' : 'PASS',
    metric: 'trajectory_error',
    actual: Number(maxActual.toFixed(4)),
    limit: maxDeviation,
    unit: 'world',
    frameIds: failFrames,
    reason: failReason,
  };
};

// ---------------------------------------------------------------------------
// D04: CollisionCheck (residual penetration <= 0.1 world units)
// ---------------------------------------------------------------------------
export const D04_CollisionCheck: AssertionFn = (ctx: AssertionContext): AssertionResult => {
  const id = 'D04_CollisionCheck';
  const maxPenetration = (ctx.testCase.parameters.maxPenetration as number | undefined) ?? 0.1;
  if (ctx.samples.length === 0) {
    return block(id, 'No samples');
  }

  let observed = false;
  let maxActual = 0;
  const failFrames: number[] = [];

  for (const sample of ctx.samples) {
    let pen: number | undefined;
    if (typeof sample.state.penetration === 'number') {
      pen = sample.state.penetration;
    } else if (Array.isArray(sample.state.collisions)) {
      const list = sample.state.collisions as Array<{ penetration?: number }>;
      pen = list.reduce((acc, item) => Math.max(acc, item.penetration ?? 0), 0);
    }
    if (pen === undefined) continue;
    observed = true;
    if (pen > maxActual) maxActual = pen;
    if (pen > maxPenetration) {
      failFrames.push(sample.frame);
    }
  }

  if (!observed) {
    return block(id, 'Missing collision/penetration probe data');
  }

  return {
    id,
    verdict: failFrames.length > 0 ? 'FAIL' : 'PASS',
    metric: 'residual_penetration',
    actual: Number(maxActual.toFixed(4)),
    limit: maxPenetration,
    unit: 'world',
    frameIds: failFrames,
    reason: failFrames.length > 0 ? `Penetration ${maxActual.toFixed(3)} exceeded ${maxPenetration}` : undefined,
  };
};

// ---------------------------------------------------------------------------
// D05: GroundContactCheck (cumulative support foot world drift <= 1.0u)
// 每一只支撑足/爪各自计漂移：parameters.supportFootAnchorIds（兼容旧的 单个 supportFootAnchorId）；
// 某帧哪些足在支撑 = state.groundedFeet（id 数组）；没给 groundedFeet 时 state.grounded 对所有列出的足生效。
// 一只足在一个连续支撑窗内的累计位移超过 maxDrift 就是滑步，按足、按窗分别计。
// ---------------------------------------------------------------------------
export const D05_GroundContactCheck: AssertionFn = (ctx: AssertionContext): AssertionResult => {
  const id = 'D05_GroundContactCheck';
  const params = ctx.testCase.parameters;
  const footIds = Array.from(
    new Set([
      ...((params.supportFootAnchorIds as readonly string[] | undefined) ?? []),
      ...((params.supportFootAnchorId as string | undefined) ? [params.supportFootAnchorId as string] : []),
    ]),
  );
  const maxDrift = (params.maxDrift as number | undefined) ?? 1.0;

  if (footIds.length === 0 || ctx.samples.length === 0) {
    return block(id, 'Missing supportFootAnchorIds or samples');
  }

  let sawGrounded = false;
  let maxDriftObserved = 0;
  let worstFoot: string | undefined;
  const failFrames: number[] = [];
  const windowStart = new Map<string, Point>();
  const windowDrift = new Map<string, number>();

  for (const sample of ctx.samples) {
    const groundedList = sample.state.groundedFeet;
    const inContact = (footId: string): boolean =>
      Array.isArray(groundedList) ? (groundedList as readonly string[]).includes(footId) : sample.state.grounded === true;
    for (const footId of footIds) {
      if (!inContact(footId)) {
        windowStart.delete(footId);
        windowDrift.delete(footId);
        continue;
      }
      const foot = findAnchor(sample.anchors, footId);
      if (!foot) {
        return block(id, `Support foot "${footId}" is in contact but has no anchor at frame ${sample.frame}`, {
          metric: 'support_foot_drift',
          unit: 'world',
          frameIds: [sample.frame],
        });
      }
      sawGrounded = true;
      const start = windowStart.get(footId);
      if (start) {
        const d = distance2D(start, foot.p);
        if (!Number.isFinite(d)) {
          return {
            id,
            verdict: 'FAIL',
            metric: 'support_foot_drift',
            unit: 'world',
            frameIds: [sample.frame],
            reason: `Support foot "${footId}" changed coordinate space at frame ${sample.frame}`,
          };
        }
        const total = (windowDrift.get(footId) ?? 0) + d;
        windowDrift.set(footId, total);
        if (total > maxDriftObserved) {
          maxDriftObserved = total;
          worstFoot = footId;
        }
        if (total > maxDrift && !failFrames.includes(sample.frame)) failFrames.push(sample.frame);
      }
      windowStart.set(footId, foot.p);
    }
  }

  if (!sawGrounded) {
    return block(id, 'No grounded contact window observed');
  }

  return {
    id,
    verdict: failFrames.length > 0 ? 'FAIL' : 'PASS',
    metric: 'support_foot_drift',
    actual: Number(maxDriftObserved.toFixed(4)),
    limit: maxDrift,
    unit: 'world',
    frameIds: failFrames,
    reason:
      failFrames.length > 0
        ? `Support foot "${worstFoot}" drift ${maxDriftObserved.toFixed(3)}u exceeded ${maxDrift}u`
        : undefined,
  };
};

// ---------------------------------------------------------------------------
// D06: BoneLengthCheck (non-projected rigid bone length error <= 1%)
// ---------------------------------------------------------------------------
export interface BoneSpec {
  startAnchorId: string;
  endAnchorId: string;
  restLength: number;
  maxErrorRatio?: number;
}

export const D06_BoneLengthCheck: AssertionFn = (ctx: AssertionContext): AssertionResult => {
  const id = 'D06_BoneLengthCheck';
  const bones = ctx.testCase.parameters.bones as readonly BoneSpec[] | undefined;
  if (!Array.isArray(bones) || bones.length === 0 || ctx.samples.length === 0) {
    return block(id, 'Missing bones spec or samples');
  }

  let maxRatio = 0;
  let limitRatio = 0.01;
  const failFrames: number[] = [];
  let missingFrame: number | undefined;

  for (const sample of ctx.samples) {
    for (const bone of bones) {
      const limit = bone.maxErrorRatio ?? 0.01;
      limitRatio = limit;
      const start = findAnchor(sample.anchors, bone.startAnchorId);
      const end = findAnchor(sample.anchors, bone.endAnchorId);
      if (!start || !end || bone.restLength <= 0) {
        missingFrame = sample.frame;
        continue;
      }
      const dx = end.p.x - start.p.x;
      const dy = end.p.y - start.p.y;
      const dz =
        (typeof end.meta?.z === 'number' ? end.meta.z : 0) -
        (typeof start.meta?.z === 'number' ? start.meta.z : 0);
      const actualLen = Math.hypot(dx, dy, dz);
      const ratio = Math.abs(actualLen - bone.restLength) / bone.restLength;
      if (ratio > maxRatio) maxRatio = ratio;
      if (ratio > limit && !failFrames.includes(sample.frame)) {
        failFrames.push(sample.frame);
      }
    }
  }

  if (missingFrame !== undefined) {
    return block(id, `Missing bone anchor at frame ${missingFrame}`, { frameIds: [missingFrame] });
  }

  return {
    id,
    verdict: failFrames.length > 0 ? 'FAIL' : 'PASS',
    metric: 'bone_length_error_ratio',
    actual: Number(maxRatio.toFixed(5)),
    limit: limitRatio,
    unit: 'ratio',
    frameIds: failFrames,
    reason: failFrames.length > 0 ? `Bone length error ${(maxRatio * 100).toFixed(2)}% exceeded ${(limitRatio * 100).toFixed(2)}%` : undefined,
  };
};

// ---------------------------------------------------------------------------
// D07: MotionContinuityCheck (shortest-arc angle delta across adjacent frames)
// ---------------------------------------------------------------------------
export const D07_MotionContinuityCheck: AssertionFn = (ctx: AssertionContext): AssertionResult => {
  const id = 'D07_MotionContinuityCheck';
  const angleKeys = ctx.testCase.parameters.angleKeys as readonly string[] | undefined;
  const maxDeltaDeg = (ctx.testCase.parameters.maxDeltaDeg as number | undefined) ?? 35;

  if (!Array.isArray(angleKeys) || angleKeys.length === 0 || ctx.samples.length < 2) {
    return block(id, 'Missing angleKeys or insufficient samples');
  }

  let observed = false;
  let maxActual = 0;
  const failFrames: number[] = [];

  for (let i = 1; i < ctx.samples.length; i++) {
    const prevAngles = ctx.samples[i - 1].state.angles as Record<string, number> | undefined;
    const currAngles = ctx.samples[i].state.angles as Record<string, number> | undefined;
    if (!prevAngles || !currAngles) continue;
    for (const key of angleKeys) {
      const a = prevAngles[key];
      const b = currAngles[key];
      if (typeof a !== 'number' || typeof b !== 'number') continue;
      observed = true;
      const delta = Math.abs(shortestAngleDeltaDeg(a, b));
      if (delta > maxActual) maxActual = delta;
      if (delta > maxDeltaDeg && !failFrames.includes(ctx.samples[i].frame)) {
        failFrames.push(ctx.samples[i].frame);
      }
    }
  }

  if (!observed) {
    return block(id, 'No angle samples found for continuity check');
  }

  return {
    id,
    verdict: failFrames.length > 0 ? 'FAIL' : 'PASS',
    metric: 'max_angle_delta',
    actual: Number(maxActual.toFixed(4)),
    limit: maxDeltaDeg,
    unit: 'deg',
    frameIds: failFrames,
    reason: failFrames.length > 0 ? `Angle jump ${maxActual.toFixed(2)}° exceeded ${maxDeltaDeg}°` : undefined,
  };
};

// ---------------------------------------------------------------------------
// D08: CycleSeamCheck (0/1 cycle seam <= 3 deg)
// ---------------------------------------------------------------------------
export const D08_CycleSeamCheck: AssertionFn = (ctx: AssertionContext): AssertionResult => {
  const id = 'D08_CycleSeamCheck';
  const maxSeamDeg = (ctx.testCase.parameters.maxSeamDeg as number | undefined) ?? 3;
  if (ctx.samples.length < 2) {
    return block(id, 'Insufficient samples for cycle seam check');
  }

  const first = ctx.samples[0];
  const last = ctx.samples[ctx.samples.length - 1];
  const firstAngles = first.state.angles as Record<string, number> | undefined;
  const lastAngles = last.state.angles as Record<string, number> | undefined;

  if (!firstAngles || !lastAngles || Object.keys(firstAngles).length === 0) {
    return block(id, 'Missing angle state at cycle seam');
  }

  let maxSeam = 0;
  for (const key of Object.keys(firstAngles)) {
    const a = firstAngles[key];
    const b = lastAngles[key];
    if (typeof a !== 'number' || typeof b !== 'number') continue;
    const diff = Math.abs(shortestAngleDeltaDeg(a, b));
    if (diff > maxSeam) maxSeam = diff;
  }

  const failed = maxSeam > maxSeamDeg;
  return {
    id,
    verdict: failed ? 'FAIL' : 'PASS',
    metric: 'cycle_seam_deg',
    actual: Number(maxSeam.toFixed(4)),
    limit: maxSeamDeg,
    unit: 'deg',
    frameIds: failed ? [first.frame, last.frame] : [],
    reason: failed ? `Cycle seam ${maxSeam.toFixed(2)}° exceeded ${maxSeamDeg}°` : undefined,
  };
};

// ---------------------------------------------------------------------------
// D09: OcclusionCheck (expected layer order between anchors)
// 证据有三层，缺一层就少一分把握：DOM 序（zIndex / frontPaintsAbove）、真实可见性（visible / opacity / alpha）、
// 像素证据（重叠区的 alpha 覆盖率）。像素证据按下面的顺序找，找到第一条就用：
//   a. state.occlusion：probes/layers 的 occlusionEvidence() 输出数组（frontId / backId 对上规则）——
//      frontVisible / backVisible 任一为 false 这帧不适用；frontOpacity < minAlpha = 没遮住；
//      overlapAlpha 为 null = 没有像素证据；overlapAlpha.coverage >= minPixelCoverage 才算真遮住了
//   b. state.probes：ProbeResult 数组里 id 为 rule.probeId 或 `<frontAnchorId>><backAnchorId>` 的那条（PASS / FAIL / BLOCKED / NA）
//   c. front 锚点的 meta.alpha（透明度）与 meta.pixelCoverage（覆盖率）
// parameters.occlusion.requirePixel = true 时只有 DOM 序 = FAIL（DOM 序不是充分条件，60 号 §5）。
// ---------------------------------------------------------------------------
export interface OcclusionRule {
  frontAnchorId: string;
  backAnchorId: string;
  whenFacing?: Facing;
  /** 对应像素探针结果的 id；不传 = `<frontAnchorId>><backAnchorId>` */
  probeId?: string;
}

export interface OcclusionParameters {
  /** 要求每帧都有像素证据；只有 zIndex 就判 FAIL */
  requirePixel?: boolean;
  /** 前方层不透明度低于它 = 看不见遮挡（默认 0.5） */
  minAlpha?: number;
  /** 重叠区 alpha 覆盖率至少要这么大才算真遮住了（默认 0.5） */
  minPixelCoverage?: number;
}

/** probes/layers.occlusionEvidence() 的输出形态（按结构认，不 import，断言层不依赖探针实现） */
export interface OcclusionEvidenceInput {
  frontId: string;
  backId: string;
  /** DOM 证据：front 是否画在 back 之后；任一方不在根下 = null */
  frontPaintsAbove: boolean | null;
  frontVisible: boolean;
  backVisible: boolean;
  frontOpacity: number;
  /** 重叠区的 alpha 覆盖率；没采到 = null */
  overlapAlpha: { coverage: number; meanAlpha: number } | null;
}

type LayerEvidence =
  | { kind: 'skip' }
  | { kind: 'alpha'; reason: string }
  | { kind: 'pixel'; ok: boolean; reason?: string }
  | { kind: 'none' }
  | { kind: 'blocked'; reason: string };

function readProbes(state: Record<string, unknown>): readonly ProbeResult[] {
  const probes = state.probes;
  return Array.isArray(probes) ? (probes as ProbeResult[]) : [];
}

function readOcclusionEvidence(state: Record<string, unknown>, rule: OcclusionRule): OcclusionEvidenceInput | undefined {
  const list = state.occlusion;
  if (!Array.isArray(list)) return undefined;
  return (list as OcclusionEvidenceInput[]).find((e) => e && e.frontId === rule.frontAnchorId && e.backId === rule.backAnchorId);
}

function layerEvidenceFor(sample: { state: Record<string, unknown>; frame: number }, rule: OcclusionRule, front: Anchor, minAlpha: number, minPixelCoverage: number): LayerEvidence {
  const pair = `${rule.frontAnchorId} > ${rule.backAnchorId}`;
  const evidence = readOcclusionEvidence(sample.state, rule);
  if (evidence) {
    if (evidence.frontVisible === false || evidence.backVisible === false) return { kind: 'skip' };
    if (Number.isFinite(evidence.frontOpacity) && evidence.frontOpacity < minAlpha) {
      return { kind: 'alpha', reason: `"${rule.frontAnchorId}" opacity ${evidence.frontOpacity.toFixed(2)} is below ${minAlpha}: it does not occlude "${rule.backAnchorId}"` };
    }
    if (evidence.overlapAlpha === null || evidence.overlapAlpha === undefined) return { kind: 'none' };
    const coverage = evidence.overlapAlpha.coverage;
    return coverage >= minPixelCoverage
      ? { kind: 'pixel', ok: true }
      : { kind: 'pixel', ok: false, reason: `Overlap alpha coverage ${coverage.toFixed(2)} of ${pair} is below ${minPixelCoverage}` };
  }
  const wanted = rule.probeId ?? `${rule.frontAnchorId}>${rule.backAnchorId}`;
  const probe = readProbes(sample.state).find((p) => p.id === wanted);
  if (probe) {
    if (probe.verdict === 'BLOCKED') return { kind: 'blocked', reason: `Pixel probe "${wanted}" is BLOCKED at frame ${sample.frame}: ${probe.reason ?? 'no reason given'}` };
    if (probe.verdict === 'NA') return { kind: 'none' };
    return probe.verdict === 'PASS'
      ? { kind: 'pixel', ok: true }
      : { kind: 'pixel', ok: false, reason: probe.reason ?? `Pixel probe "${wanted}" reports ${probe.metric ?? ''} ${String(probe.actual)} (limit ${String(probe.limit)})` };
  }
  const alpha = front.meta?.alpha;
  if (typeof alpha === 'number') {
    if (alpha < minAlpha) {
      return { kind: 'alpha', reason: `"${front.id}" alpha ${alpha.toFixed(2)} is below ${minAlpha}: it does not occlude "${rule.backAnchorId}"` };
    }
    const coverage = front.meta?.pixelCoverage;
    if (typeof coverage === 'number') {
      return coverage >= minPixelCoverage
        ? { kind: 'pixel', ok: true }
        : { kind: 'pixel', ok: false, reason: `Pixel coverage ${coverage.toFixed(2)} of ${pair} is below ${minPixelCoverage}` };
    }
  }
  return { kind: 'none' };
}

export const D09_OcclusionCheck: AssertionFn = (ctx: AssertionContext): AssertionResult => {
  const id = 'D09_OcclusionCheck';
  const rules = ctx.testCase.parameters.occlusionRules as readonly OcclusionRule[] | undefined;
  if (!Array.isArray(rules) || rules.length === 0 || ctx.samples.length === 0) {
    return block(id, 'Missing occlusionRules or samples');
  }
  const occlusion = (ctx.testCase.parameters.occlusion ?? {}) as OcclusionParameters;
  const requirePixel = occlusion.requirePixel === true;
  const minAlpha = occlusion.minAlpha ?? 0.5;
  const minPixelCoverage = occlusion.minPixelCoverage ?? 0.5;

  let checked = 0;
  let withPixelEvidence = 0;
  const failFrames: number[] = [];
  const reasons = new Map<number, string[]>();
  const note = (frame: number, text: string): void => {
    reasons.set(frame, [...(reasons.get(frame) ?? []), text]);
  };

  for (const sample of ctx.samples) {
    for (const rule of rules) {
      if (rule.whenFacing && ctx.testCase.view.facing !== rule.whenFacing) continue;
      const front = findAnchor(sample.anchors, rule.frontAnchorId);
      const back = findAnchor(sample.anchors, rule.backAnchorId);
      if (!front || !back || front.zIndex === undefined || back.zIndex === undefined) {
        return block(id, `Missing anchor or zIndex for occlusion rule ${rule.frontAnchorId} > ${rule.backAnchorId}`, {
          frameIds: [sample.frame],
        });
      }
      const evidence = readOcclusionEvidence(sample.state, rule);
      // 这一帧前方 / 后方根本没画出来：规则在这帧不适用，不算检查过
      if (front.visible === false || back.visible === false || (evidence && (evidence.frontVisible === false || evidence.backVisible === false))) continue;
      const layer = layerEvidenceFor(sample, rule, front, minAlpha, minPixelCoverage);
      if (layer.kind === 'skip') continue;
      checked++;
      if (layer.kind === 'blocked') {
        return block(id, layer.reason, { frameIds: [sample.frame] });
      }
      if (layer.kind === 'alpha') {
        note(sample.frame, layer.reason);
        if (!failFrames.includes(sample.frame)) failFrames.push(sample.frame);
        continue;
      }
      if (layer.kind === 'pixel') withPixelEvidence++;
      const domAbove = front.zIndex > back.zIndex;
      const paintAbove = evidence?.frontPaintsAbove;
      let frameOk = true;
      if (!domAbove) {
        frameOk = false;
        note(sample.frame, `DOM order: "${front.id}" zIndex ${front.zIndex} <= "${back.id}" zIndex ${back.zIndex}`);
      }
      if (paintAbove === false) {
        frameOk = false;
        note(sample.frame, `Paint order: "${front.id}" is painted before "${back.id}"`);
      }
      if (layer.kind === 'pixel' && !layer.ok) {
        frameOk = false;
        note(sample.frame, layer.reason!);
      }
      if (requirePixel && layer.kind === 'none') {
        frameOk = false;
        note(sample.frame, `only DOM order is available for "${front.id}" > "${back.id}", pixel evidence is required`);
      }
      if (!frameOk && !failFrames.includes(sample.frame)) failFrames.push(sample.frame);
    }
  }

  if (checked === 0) {
    return { id, verdict: 'NA', frameIds: [], naReason: 'No occlusion rule matched current view facing or the layers were not drawn' };
  }

  if (failFrames.length > 0) {
    const first = failFrames[0];
    return {
      id,
      verdict: 'FAIL',
      metric: 'occlusion_violations',
      actual: failFrames.length,
      limit: 0,
      unit: 'frames',
      frameIds: failFrames,
      reason: `Occlusion order violated on ${failFrames.length} frame(s); frame ${first}: ${reasons.get(first)!.join('; ')}`,
    };
  }

  return {
    id,
    verdict: 'PASS',
    metric: 'occlusion_violations',
    actual: 0,
    limit: 0,
    unit: 'frames',
    frameIds: [],
    reason:
      withPixelEvidence === 0
        ? `PASS on DOM order only: no pixel evidence was supplied for ${checked} check(s)`
        : `PASS on DOM order plus pixel evidence (${withPixelEvidence}/${checked} checks)`,
  };
};
// ---------------------------------------------------------------------------
// D10: SpeedSyncCheck (actual speed vs the scenario's speed contract; no footsteps when stopped)
// 期望速度只来自场景声明的独立合同 parameters.speedContract { value, unit, source }（文档 / 规则编号出处），
// 不再读 adapter 自己报的 state.expectedSpeed——拿生产输出和它自己比没有意义。
// unit 必须与 root 所在坐标空间一致：world → 'world-units/s'，svg → 'svg-units/s'，css-px → 'css-px/s'，device-px → 'device-px/s'。
// state.moving === false 的帧期望速度为 0：位移超过 parameters.stoppedMaxSpeed（默认 0）= 停步还在动。
//
// 一帧的速度 = 这一帧实际走过的距离 ÷ 这一帧真正在移动的时间（60 号 §5「实际路径距离、时间」），按样本带了什么量：
// - 带 state.moveTimeMs（移动核心 frameTravel 报的「这一帧真正在移动的时间」，毫秒）：分母是它，不是帧长。真实路线的到达帧、
//   被实体挡下的帧、等门的帧都只走了帧的一部分，按帧长除会把到达帧误判成变慢（250 ms 的帧只走 166.7 ms = 差 33%）。
//   距离沿这一帧实际走过的折线逐段累加：上一帧 root → curr.trace 里真走到的路径点 → 当前 root（拐弯的帧是 L 形，
//   不按首尾直线切角）；每段按 parameters.perspectiveYScale（0 < 值 ≤ 1，缺省 1）还原成 2.5D 地面路程 hypot(dx, dy / yScale)，
//   因为 world 空间的合同值是地面速度（57 号 ACTOR_WALK_SPEED / ACTOR_JOG_SPEED）；state.jogging === true 的帧按屏幕距离
//   （人形小跑不折算透视，同生产 perspectiveGroundDistance 的调用例外）。
//   moveTimeMs = 0 的帧 = 没在动（到达以后、顶住、等门）：按停步规则量——首尾位移 ÷ 帧长 ≤ stoppedMaxSpeed，没位移就不算速度样本；
//   有位移 = FAIL（瞬移本身归 D03，速度这一项不能 PASS）。
// - 不带 state.moveTimeMs：沿用按帧长的算法（首尾直线位移 ÷ 帧长），旧 adapter 的结论不变。
// 两种分母用同一个容差 parameters.maxSpeedErrorRatio（默认 0.15）。
// ---------------------------------------------------------------------------
export interface SpeedContract {
  value: number;
  unit: string;
  /** 这份合同的出处（文档章节 / 规则 id），审查时可追溯 */
  source: string;
}

export const SPEED_UNITS_BY_SPACE: Readonly<Record<Space, string>> = {
  world: 'world-units/s',
  svg: 'svg-units/s',
  'css-px': 'css-px/s',
  'device-px': 'device-px/s',
};

export function validateSpeedContract(contract: unknown): string | null {
  if (!contract || typeof contract !== 'object') {
    return 'D10 requires parameters.speedContract { value, unit, source } declared by the scenario';
  }
  const c = contract as Partial<SpeedContract>;
  if (typeof c.value !== 'number' || !Number.isFinite(c.value) || c.value < 0) {
    return `speedContract.value must be a finite non-negative number, got ${String(c.value)}`;
  }
  if (typeof c.unit !== 'string' || c.unit.trim().length === 0) {
    return 'speedContract.unit is missing';
  }
  if (typeof c.source !== 'string' || c.source.trim().length === 0) {
    return 'speedContract.source is missing: the expected speed must cite an independent contract';
  }
  return null;
}

/**
 * 这一帧实际走过的路程（地面单位）：上一帧 root → curr.trace 里真走到的路径点 → 当前 root，逐段 hypot(dx, dy / yScale)。
 * 端点取样本的 root、不取 trace 自己的首尾（正常是同一组值；只改 root 不改 trace 的样本也就逃不掉）。
 * trace 里有别的坐标空间的点 = 不可比，返回 null。
 */
function frameGroundPath(prevRoot: Point, currRoot: Point, trace: readonly Point[] | undefined, yScale: number): number | null {
  // 轨迹探针给的 trace = [上一帧位置, 路径点…, 当前位置]：只取中间真走到的路径点
  const waypoints = trace && trace.length > 2 ? trace.slice(1, -1) : [];
  let from = prevRoot;
  let len = 0;
  for (const p of waypoints) {
    if (p.space !== currRoot.space) return null;
    len += Math.hypot(p.x - from.x, (p.y - from.y) / yScale);
    from = p;
  }
  return len + Math.hypot(currRoot.x - from.x, (currRoot.y - from.y) / yScale);
}

export const D10_SpeedSyncCheck: AssertionFn = (ctx: AssertionContext): AssertionResult => {
  const id = 'D10_SpeedSyncCheck';
  const maxSpeedErrorRatio = (ctx.testCase.parameters.maxSpeedErrorRatio as number | undefined) ?? 0.15;
  const stoppedMaxSpeed = (ctx.testCase.parameters.stoppedMaxSpeed as number | undefined) ?? 0;
  const contractProblem = validateSpeedContract(ctx.testCase.parameters.speedContract);
  if (contractProblem) {
    return block(id, contractProblem);
  }
  const yScale = ctx.testCase.parameters.perspectiveYScale ?? 1;
  if (typeof yScale !== 'number' || !Number.isFinite(yScale) || yScale <= 0 || yScale > 1) {
    return block(id, `parameters.perspectiveYScale must be a finite number in (0, 1] when declared, got ${String(yScale)}`);
  }
  const contract = ctx.testCase.parameters.speedContract as SpeedContract;
  if (ctx.samples.length < 2) {
    return block(id, 'Insufficient samples for speed sync check');
  }

  let observed = false;
  let maxErr = 0;
  const failFrames: number[] = [];
  let failReason: string | undefined;
  const fail = (frame: number, reason: string): void => {
    if (!failFrames.includes(frame)) failFrames.push(frame);
    failReason = reason;
  };

  for (let i = 1; i < ctx.samples.length; i++) {
    const prev = ctx.samples[i - 1];
    const curr = ctx.samples[i];
    const moving = curr.state.moving;
    const stopped = moving === false;

    if (stopped && curr.events.includes('footstep')) {
      observed = true;
      fail(curr.frame, `Footstep emitted while stopped at frame ${curr.frame}`);
      continue;
    }

    if (prev.root && curr.root) {
      if (curr.root.space !== prev.root.space) {
        return {
          id,
          verdict: 'FAIL',
          metric: 'speed_sync_error_ratio',
          unit: 'ratio',
          frameIds: [curr.frame],
          reason: `Root coordinate space changed from "${prev.root.space}" to "${curr.root.space}" at frame ${curr.frame}`,
        };
      }
      if (contract.unit !== SPEED_UNITS_BY_SPACE[curr.root.space]) {
        return {
          id,
          verdict: 'FAIL',
          metric: 'speed_sync_error_ratio',
          unit: 'ratio',
          frameIds: [curr.frame],
          reason: `Speed contract unit "${contract.unit}" does not match root space "${curr.root.space}" (${SPEED_UNITS_BY_SPACE[curr.root.space]})`,
        };
      }
      const dtSec = (curr.tMs - prev.tMs) / 1000;
      if (dtSec > 0) {
        const moved = distance2D(prev.root, curr.root);
        if (!Number.isFinite(moved)) {
          observed = true;
          fail(curr.frame, `Root positions are not comparable at frame ${curr.frame}`);
          continue;
        }
        const frameSpeed = moved / dtSec;
        const moveMs = curr.state.moveTimeMs;
        // null = 样本没带移动时间：按帧长量
        const movingTime = typeof moveMs === 'number' ? moveMs : null;
        if (movingTime !== null && (!Number.isFinite(movingTime) || movingTime < 0)) {
          observed = true;
          fail(curr.frame, `state.moveTimeMs must be a finite non-negative number of milliseconds at frame ${curr.frame}, got ${String(moveMs)}`);
          continue;
        }
        if (stopped || movingTime === 0) {
          // 没在动的帧：期望速度 0（到达以后、顶住、等门；带移动时间而它为 0 的帧也是这一类）
          observed = true;
          if (frameSpeed > stoppedMaxSpeed) {
            fail(
              curr.frame,
              stopped
                ? `Moved ${frameSpeed.toFixed(3)} ${contract.unit} while stopped at frame ${curr.frame} (limit ${stoppedMaxSpeed})`
                : `Moved ${moved.toFixed(3)} ${contract.unit} at frame ${curr.frame} with no moving time (state.moveTimeMs = 0): ${frameSpeed.toFixed(3)} ${contract.unit}/s over the frame (limit ${stoppedMaxSpeed})`,
            );
          }
          continue;
        }
        observed = true;
        let actualSpeed = frameSpeed;
        if (movingTime !== null) {
          const path = frameGroundPath(prev.root, curr.root, curr.trace, curr.state.jogging === true ? 1 : yScale);
          if (path === null) {
            fail(curr.frame, `Trace point space differs from root space "${curr.root.space}" at frame ${curr.frame}`);
            continue;
          }
          actualSpeed = path / (movingTime / 1000);
        }
        if (!Number.isFinite(actualSpeed)) {
          fail(curr.frame, `Root positions are not comparable at frame ${curr.frame}`);
          continue;
        }
        const expectedSpeed = contract.value;
        const denom = Math.max(expectedSpeed, 1e-3);
        const errRatio = Math.abs(actualSpeed - expectedSpeed) / denom;
        if (errRatio > maxErr) maxErr = errRatio;
        if (errRatio > maxSpeedErrorRatio) {
          fail(curr.frame, `Speed mismatch ${(errRatio * 100).toFixed(1)}% at frame ${curr.frame}: ${actualSpeed.toFixed(2)} vs contract ${expectedSpeed} ${contract.unit} (${contract.source})`);
        }
      }
    }
  }

  if (!observed) {
    return block(id, 'Missing speed/movement probe data');
  }

  return {
    id,
    verdict: failFrames.length > 0 ? 'FAIL' : 'PASS',
    metric: 'speed_sync_error_ratio',
    actual: Number(maxErr.toFixed(4)),
    limit: maxSpeedErrorRatio,
    unit: 'ratio',
    frameIds: failFrames,
    reason: failReason,
  };
};

// ---------------------------------------------------------------------------
// D11: StateTransitionCheck (legal event/state sequence & no duplicate commits)
// ---------------------------------------------------------------------------
export const D11_StateTransitionCheck: AssertionFn = (ctx: AssertionContext): AssertionResult => {
  const id = 'D11_StateTransitionCheck';
  const expected = ctx.testCase.parameters.expectedEvents as readonly string[] | undefined;
  const forbidDuplicates = ctx.testCase.parameters.forbidDuplicates !== false;

  if (!Array.isArray(expected) || expected.length === 0 || ctx.samples.length === 0) {
    return block(id, 'Missing expectedEvents or samples');
  }

  const observedEvents: Array<{ event: string; frame: number }> = [];
  for (const sample of ctx.samples) {
    for (const ev of sample.events) {
      observedEvents.push({ event: ev, frame: sample.frame });
    }
  }

  if (observedEvents.length === 0) {
    return { id, verdict: 'FAIL', frameIds: [0], reason: 'No transition events observed' };
  }

  // Check duplicates if forbidden
  if (forbidDuplicates) {
    const seen = new Set<string>();
    for (const item of observedEvents) {
      if (expected.includes(item.event)) {
        if (seen.has(item.event)) {
          return {
            id,
            verdict: 'FAIL',
            frameIds: [item.frame],
            reason: `Duplicate transition event "${item.event}" at frame ${item.frame}`,
          };
        }
        seen.add(item.event);
      }
    }
  }

  // Verify ordered subsequence
  let cursor = 0;
  for (const item of observedEvents) {
    if (cursor < expected.length && item.event === expected[cursor]) {
      cursor++;
    }
  }

  if (cursor < expected.length) {
    return {
      id,
      verdict: 'FAIL',
      metric: 'matched_transitions',
      actual: cursor,
      limit: expected.length,
      unit: 'events',
      frameIds: [ctx.samples[ctx.samples.length - 1].frame],
      reason: `Incomplete or out-of-order transition sequence: matched ${cursor}/${expected.length} (missing "${expected[cursor]}")`,
    };
  }

  return {
    id,
    verdict: 'PASS',
    metric: 'matched_transitions',
    actual: cursor,
    limit: expected.length,
    unit: 'events',
    frameIds: [],
  };
};

// ---------------------------------------------------------------------------
// D12: VisualReviewCheck (strict: a review only counts when it covers the whole case and is bound to this run)
//   1. 记录完整：reviewer / reviewedAt / reviewerKind（human | vision-agent）
//   2. 绑定：run 给了输入指纹时 review.inputFingerprint 必须一致
//   3. 每一帧都有图：samples 的 artifactId 必须是本案的帧产物，否则审阅无从对照图像
//   4. 覆盖：固定相位 = 全部帧都要看过；连续 = adapter 在 state.keyFrames 列出的关键帧都要看过；
//      看过的帧必须属于本案（看了别的 case 的帧 = 绑错记录）
//   5. 连续 case 还要有本案的真实录像：observedClips 绑定到本案 video 产物，Timeline.speeds（默认 [1]）
//      每一档倍率都有一段被看过的录像，且都出现在 observedSpeeds 里
//   审阅 FAIL 仍是 FAIL（缺陷是缺陷）；覆盖不全 = BLOCKED，绝不 PASS。
// ---------------------------------------------------------------------------
export const D12_VisualReviewCheck: AssertionFn = (ctx: AssertionContext): AssertionResult => {
  const id = 'D12_VisualReviewCheck';
  const review = ctx.review;
  const samples = ctx.samples;
  const artifacts = ctx.artifacts ?? [];

  if (!review) {
    return block(id, 'visual review pending: human or vision-capable agent sign-off is required');
  }
  if (typeof review.reviewer !== 'string' || review.reviewer.trim().length === 0) {
    return block(id, 'Visual review missing reviewer identity');
  }
  if (typeof review.reviewedAt !== 'string' || review.reviewedAt.trim().length === 0) {
    return block(id, 'Visual review missing reviewedAt');
  }
  if (review.reviewerKind !== 'human' && review.reviewerKind !== 'vision-agent') {
    return block(id, `Visual review missing reviewerKind ("human" | "vision-agent"), got ${String(review.reviewerKind)}`);
  }
  if (!Array.isArray(review.observedFrames) || !Array.isArray(review.observedClips)) {
    return block(id, 'Visual review record is malformed: observedFrames / observedClips must be arrays');
  }
  const expectedFingerprint = (ctx as { inputFingerprint?: string }).inputFingerprint;
  if (expectedFingerprint !== undefined && review.inputFingerprint !== expectedFingerprint) {
    return block(id, `Visual review is bound to input "${review.inputFingerprint ?? '<none>'}" but this run is "${expectedFingerprint}"`);
  }
  if (review.verdict === 'FAIL') {
    return { id, verdict: 'FAIL', frameIds: review.defectFrames ?? [], reason: review.notes || 'Visual review marked FAIL' };
  }
  if (review.verdict === 'BLOCKED') {
    return block(id, review.notes || 'Visual review marked BLOCKED', { frameIds: review.defectFrames ?? [] });
  }

  if (samples.length === 0) {
    return block(id, 'No frames were sampled: nothing to review');
  }

  // 3. 每一帧都有图
  const frameArtifactIds = new Set(artifacts.filter((a) => a.kind === 'frame' || a.kind === 'frame-detail').map((a) => a.id));
  const sampleFrames = new Set(samples.map((s) => s.frame));
  for (const sample of samples) {
    if (!frameArtifactIds.has(sample.artifactId)) {
      return block(id, `Frame ${sample.frame} has no saved image (artifactId "${sample.artifactId}" is not a frame artifact of this case): the review cannot be bound to images`, {
        frameIds: [sample.frame],
      });
    }
  }

  // 4. 覆盖
  const continuous =
    ctx.testCase.timeline.sampleMode === 'continuous' || samples.some((s) => s.timing !== undefined);
  let required: number[];
  if (continuous) {
    const keyFrames = new Set<number>();
    for (const sample of samples) {
      const listed = sample.state.keyFrames;
      if (!Array.isArray(listed)) continue;
      for (const f of listed as readonly unknown[]) {
        if (typeof f !== 'number' || !Number.isInteger(f)) {
          return block(id, `state.keyFrames must be integer frame numbers, got ${String(f)} at frame ${sample.frame}`);
        }
        keyFrames.add(f);
      }
    }
    if (keyFrames.size === 0) {
      return block(id, 'Continuous case lists no key frames (state.keyFrames): review coverage cannot be checked');
    }
    const unknownKeys = [...keyFrames].filter((f) => !sampleFrames.has(f));
    if (unknownKeys.length > 0) {
      return block(id, `state.keyFrames lists frame(s) ${unknownKeys.join(', ')} that were never sampled`);
    }
    required = [...keyFrames].sort((a, b) => a - b);
  } else {
    required = samples.map((s) => s.frame);
  }
  const observed = new Set(review.observedFrames as readonly number[]);
  const foreign = [...observed].filter((f) => !sampleFrames.has(f)).sort((a, b) => a - b);
  if (foreign.length > 0) {
    return block(id, `Visual review observed frame(s) ${foreign.join(', ')} that are not part of this case`);
  }
  const missing = required.filter((f) => !observed.has(f));
  if (missing.length > 0) {
    return block(id, `Visual review incomplete: ${required.length - missing.length}/${required.length} ${continuous ? 'key ' : ''}frames observed (missing ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ', …' : ''})`, {
      frameIds: missing,
    });
  }

  // 5. 连续 case 的真实录像与倍率
  const clipArtifacts = artifacts.filter((a) => a.kind === 'video');
  const clipKey = (a: (typeof clipArtifacts)[number]): string => a.clipId ?? a.id;
  const observedClips = review.observedClips as readonly string[];
  for (const clipId of observedClips) {
    if (!clipArtifacts.some((a) => clipKey(a) === clipId || a.id === clipId)) {
      return block(id, `Visual review observed clip "${clipId}" that is not a recording of this case`);
    }
  }
  if (continuous) {
    if (clipArtifacts.length === 0) {
      return block(id, 'Continuous case has no recorded clip: the review cannot be bound to a real recording');
    }
    if (observedClips.length === 0) {
      return block(id, 'Continuous case: no clip was observed (continuous playback observation required)');
    }
    const speeds = ctx.testCase.timeline.speeds ?? [1];
    const observedSpeeds = new Set((review.observedSpeeds ?? []) as readonly number[]);
    for (const speed of speeds) {
      const clipAtSpeed = observedClips.some((clipId) =>
        clipArtifacts.some((a) => (clipKey(a) === clipId || a.id === clipId) && a.speed === speed),
      );
      if (!clipAtSpeed) {
        return block(id, `Continuous case: no observed clip plays at ${speed}x (Timeline.speeds)`);
      }
      if (!observedSpeeds.has(speed)) {
        return block(id, `Continuous case: speed ${speed}x is in Timeline.speeds but not in ReviewRecord.observedSpeeds`);
      }
    }
  }

  return { id, verdict: 'PASS', frameIds: [] };
};

export const ALL_ASSERTIONS: ReadonlyMap<string, AssertionFn> = new Map<string, AssertionFn>([
  ['D01_ConnectionCheck', D01_ConnectionCheck],
  ['D02_AttachmentCheck', D02_AttachmentCheck],
  ['D03_TrajectoryCheck', D03_TrajectoryCheck],
  ['D04_CollisionCheck', D04_CollisionCheck],
  ['D05_GroundContactCheck', D05_GroundContactCheck],
  ['D06_BoneLengthCheck', D06_BoneLengthCheck],
  ['D07_MotionContinuityCheck', D07_MotionContinuityCheck],
  ['D08_CycleSeamCheck', D08_CycleSeamCheck],
  ['D09_OcclusionCheck', D09_OcclusionCheck],
  ['D10_SpeedSyncCheck', D10_SpeedSyncCheck],
  ['D11_StateTransitionCheck', D11_StateTransitionCheck],
  ['D12_VisualReviewCheck', D12_VisualReviewCheck],
  [D13_ID, D13_GarmentAttachmentCheck],
  [D14_ID, D14_CoordinationCheck],
  [D15_ID, D15_SupportWindowsCheck],
]);
