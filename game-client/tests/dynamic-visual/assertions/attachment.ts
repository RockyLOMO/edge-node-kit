/**
 * D13 GarmentAttachmentCheck（60 号 §5 缺口行 36：服饰必须逐帧判定——袖口 / 袖端 / 下摆 / 带端必须跟着它的骨段走）。
 *
 * 每条绑定声明一个服饰点（cuff / sleeve end / hem / strap end）和它骑的骨段（start → end，例如肩 → 肘、肘 → 腕）。
 * 每帧、每条绑定做两项独立测量：
 * 1. 点到骨段的距离（点到线段的垂距，投影夹到 [0,1] 端点），按骨长归一——单位是「骨长倍数」，
 *    2.5D 景深投影下骨和点一起缩，比值不跟投影走（非投影长度，60 号 §3/U60-04）；
 * 2. 点在骨上的纵向偏移 t（(p−start)·b / |b|²，骨长倍数）相邻两帧不许跳——摆动可以，瞬移不行。
 *
 * 全部用渲染出来的锚点坐标，不拿 solver 的预期值。骨退化成一个点（肢体塌了）这一帧直接 FAIL：
 * 服饰不可能骑在一段不存在的骨上。锚点缺失 = BLOCKED；锚点坐标空间不一致 = FAIL（坐标误用，U60-04）。
 *
 * 参数（case 声明，审查时可覆盖）：
 *   parameters.garmentBindings: GarmentBindingSpec[]
 *     pointAnchorId / boneStartAnchorId / boneEndAnchorId  锚点 id
 *     maxDistBoneLengths?     点到骨段的距离上限（骨长倍数，默认 0.25）
 *     maxOffsetJumpBoneLengths?  相邻帧纵向偏移跳变上限（骨长倍数，默认 0.2）
 *     space?                  声明时要求锚点都在这个坐标空间
 */
import type { Anchor, AssertionContext, AssertionFn, AssertionResult, Point, Space } from '../core/types.js';

export const D13_ID = 'D13_GarmentAttachmentCheck';

export interface GarmentBindingSpec {
  readonly pointAnchorId: string;
  readonly boneStartAnchorId: string;
  readonly boneEndAnchorId: string;
  readonly maxDistBoneLengths?: number;
  readonly maxOffsetJumpBoneLengths?: number;
  readonly space?: Space;
}

export const D13_DEFAULT_MAX_DIST_BONE_LENGTHS = 0.25;
export const D13_DEFAULT_MAX_OFFSET_JUMP_BONE_LENGTHS = 0.2;

function findAnchor(anchors: readonly Anchor[], id: string): Anchor | undefined {
  return anchors.find((a) => a.id === id);
}

/** 点到线段 ab 的垂距（投影夹到端点）；b 退化时返回 null */
function pointToSegment(p: Point, a: Point, b: Point): { dist: number; t: number; boneLen: number } | null {
  const bx = b.x - a.x;
  const by = b.y - a.y;
  const len = Math.hypot(bx, by);
  if (len < 1e-9) return null;
  const tRaw = ((p.x - a.x) * bx + (p.y - a.y) * by) / (len * len);
  const t = Math.max(0, Math.min(1, tRaw));
  const qx = a.x + t * bx;
  const qy = a.y + t * by;
  return { dist: Math.hypot(p.x - qx, p.y - qy), t: tRaw, boneLen: len };
}

export const D13_GarmentAttachmentCheck: AssertionFn = (ctx: AssertionContext): AssertionResult => {
  const id = D13_ID;
  const specs = ctx.testCase.parameters.garmentBindings as readonly GarmentBindingSpec[] | undefined;
  if (!Array.isArray(specs) || specs.length === 0 || ctx.samples.length === 0) {
    return { id, verdict: 'BLOCKED', frameIds: [], reason: 'Missing garmentBindings spec or samples' };
  }

  let maxDistNorm = 0;
  let limitDist = D13_DEFAULT_MAX_DIST_BONE_LENGTHS;
  let limitJump = D13_DEFAULT_MAX_OFFSET_JUMP_BONE_LENGTHS;
  const failFrames: number[] = [];
  const reasons: string[] = [];
  let missingFrame: number | undefined;
  const prevOffset = new Map<string, number>();

  const fail = (frame: number, reason: string): void => {
    if (!failFrames.includes(frame)) failFrames.push(frame);
    if (reasons.length < 6) reasons.push(`frame ${frame}: ${reason}`);
  };

  for (const sample of ctx.samples) {
    for (const spec of specs) {
      const limit = spec.maxDistBoneLengths ?? D13_DEFAULT_MAX_DIST_BONE_LENGTHS;
      const jump = spec.maxOffsetJumpBoneLengths ?? D13_DEFAULT_MAX_OFFSET_JUMP_BONE_LENGTHS;
      limitDist = limit;
      limitJump = jump;
      const key = `${spec.pointAnchorId}@${spec.boneStartAnchorId}>${spec.boneEndAnchorId}`;
      const point = findAnchor(sample.anchors, spec.pointAnchorId);
      const start = findAnchor(sample.anchors, spec.boneStartAnchorId);
      const end = findAnchor(sample.anchors, spec.boneEndAnchorId);
      if (!point || !start || !end) {
        missingFrame = sample.frame;
        continue;
      }
      const spaces = new Set([point.p.space, start.p.space, end.p.space]);
      if (spaces.size !== 1 || (spec.space && point.p.space !== spec.space)) {
        fail(sample.frame, `Coordinate space mismatch for garment point "${spec.pointAnchorId}" ([${[...spaces].join(', ')}]${spec.space ? `, expected ${spec.space}` : ''})`);
        continue;
      }
      if (![point, start, end].every((a) => Number.isFinite(a.p.x) && Number.isFinite(a.p.y))) {
        fail(sample.frame, `Non-finite coordinate in garment binding ${key}`);
        continue;
      }
      const seg = pointToSegment(point.p, start.p, end.p);
      if (seg === null) {
        fail(sample.frame, `Bone ${spec.boneStartAnchorId} → ${spec.boneEndAnchorId} degenerated to a point: garment "${spec.pointAnchorId}" cannot ride a collapsed bone`);
        continue;
      }
      const distNorm = seg.dist / seg.boneLen;
      if (distNorm > maxDistNorm) maxDistNorm = distNorm;
      if (distNorm > limit) {
        fail(sample.frame, `Garment point "${spec.pointAnchorId}" is ${distNorm.toFixed(3)} bone lengths off ${spec.boneStartAnchorId} → ${spec.boneEndAnchorId} (limit ${limit})`);
      }
      const prev = prevOffset.get(key);
      if (prev !== undefined) {
        const dJump = Math.abs(seg.t - prev);
        if (dJump > jump) {
          fail(sample.frame, `Garment point "${spec.pointAnchorId}" jumped ${dJump.toFixed(3)} bone lengths along its bone between frames (limit ${jump})`);
        }
      }
      prevOffset.set(key, seg.t);
    }
  }

  if (missingFrame !== undefined) {
    return {
      id,
      verdict: 'BLOCKED',
      metric: 'garment_bone_offset',
      unit: 'bone-lengths',
      frameIds: [missingFrame],
      reason: `Missing garment/bone anchor at frame ${missingFrame}`,
    };
  }

  return {
    id,
    verdict: failFrames.length > 0 ? 'FAIL' : 'PASS',
    metric: 'garment_bone_offset',
    actual: Number(maxDistNorm.toFixed(4)),
    limit: limitDist,
    unit: 'bone-lengths',
    frameIds: failFrames,
    reason: failFrames.length > 0 ? `Garment off its bone or offset jump (offset jump limit ${limitJump} bone lengths): ${reasons.join('; ')}` : undefined,
  };
};
