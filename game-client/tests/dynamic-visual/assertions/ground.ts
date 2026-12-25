/**
 * D15 SupportWindowsCheck（60 号 §5 缺口行 37：多爪 / 两脚的支撑窗必须按「每一只脚、每一个窗」判定，
 * 不合成一只「支撑脚」）。
 *
 * 与 D05 的分工：D05 盯「一个支撑窗内累计漂移 ≤ maxDrift」这一件事（合同不动）；D15 盯支撑窗的结构——
 * - 声明的每一只脚在整个采样里至少要有一个支撑窗（requireWindowPerFoot，默认开）：
 *   走 / 跑循环里一只脚从不落地 = 悬浮肢体，是产品缺陷；一只都不落 = 没有支撑窗可测，BLOCKED；
 * - 每个窗自己的漂移 ≤ maxDriftPerWindow（默认 1.0 世界单位，与 D05 同值；哪个窗超限点名哪只脚第几个窗）；
 * - 窗与事件的一致性：adapter 报了 plant:<foot> / lift:<foot> 事件（接触探针的输出）时，每个窗的起止
 *   必须落在对应事件的 ±1 帧内（事件是另一条独立观察链，两边对不上就是假的接触数据）。
 *   窗尾不要求 lift 事件只有两种情况：采样结束时还开着的窗按 end 合上（接触探针自己的 endReason 也是 'end'）；
 *   窗尾这一帧脚从观察里消失（探针记 lost:<foot>）。这两种窗照旧计入、照旧查漂移与 plant 对齐。
 *   （2026-12-15 在 57 号宠物矩阵上实测：固定相位 32 相位 + 接缝帧的循环采样里，落地相位靠后的脚在最后一帧仍撑着，
 *   旧实现把这种窗判成 FAIL，实测漂移只有 0.0004–0.0033u，并不是滑步。）
 * - 事件链存在时的「整只脚一个 lift / plant 事件都没有」是漏判点，不是「没法对齐」：窗真的抬了脚却没有 lift 事件 → FAIL；
 *   整个采样一个接触事件都没有 → 对齐不适用，结论里明说，不悄悄当通过。
 *
 * 窗的重建只认观察值：state.groundedFeet（这一帧哪些脚撑地；没有它时 state.grounded === true 对所有声明的脚
 * 生效，与 D05 同一约定）+ 锚点里这只脚的世界坐标。窗 = 同一只脚连续撑地的相邻帧。
 *
 * 参数（case 声明，审查时可覆盖）：
 *   parameters.supportWindows: {
 *     footAnchorIds: string[]        每只脚的锚点 id（世界坐标；就是 D05 的 supportFootAnchorIds 那组）
 *     maxDriftPerWindow?: number     默认 1.0
 *     requireWindowPerFoot?: boolean 默认 true
 *     eventToleranceFrames?: number  plant / lift 事件对齐窗起止的容差，默认 1
 *   }
 */
import type { Anchor, AssertionContext, AssertionFn, AssertionResult } from '../core/types.js';

export const D15_ID = 'D15_SupportWindowsCheck';

export interface SupportWindowsParameters {
  readonly footAnchorIds: readonly string[];
  readonly maxDriftPerWindow?: number;
  readonly requireWindowPerFoot?: boolean;
  readonly eventToleranceFrames?: number;
}

export const D15_DEFAULT_MAX_DRIFT = 1.0;
export const D15_DEFAULT_EVENT_TOLERANCE_FRAMES = 1;

interface WindowRec {
  readonly foot: string;
  readonly startFrame: number;
  endFrame: number;
  drift: number;
}

function findAnchor(anchors: readonly Anchor[], id: string): Anchor | undefined {
  return anchors.find((a) => a.id === id);
}

export const D15_SupportWindowsCheck: AssertionFn = (ctx: AssertionContext): AssertionResult => {
  const id = D15_ID;
  const params = (ctx.testCase.parameters.supportWindows ?? {}) as SupportWindowsParameters;
  const footIds = params.footAnchorIds ?? [];
  const maxDrift = params.maxDriftPerWindow ?? D15_DEFAULT_MAX_DRIFT;
  const requirePerFoot = params.requireWindowPerFoot !== false;
  const eventTol = params.eventToleranceFrames ?? D15_DEFAULT_EVENT_TOLERANCE_FRAMES;

  if (footIds.length === 0 || ctx.samples.length === 0) {
    return { id, verdict: 'BLOCKED', frameIds: [], reason: 'Missing parameters.supportWindows.footAnchorIds or samples' };
  }

  // 事件链：plant:<foot> / lift:<foot> / lost:<foot> 出现的帧（contact 探针的独立观察）。
  // 事件里的脚名是接触探针的脚 id；锚点 id 可能带 contactAnchors 的 support_foot_ 前缀（如 worldTrace 的
  // 锚点 support_foot_foot_a ↔ 事件 plant:foot_a）——两个名字都认。
  const eventNamesOf = (anchorId: string): readonly string[] =>
    anchorId.startsWith('support_foot_') ? [anchorId, anchorId.slice('support_foot_'.length)] : [anchorId];
  const plantFrames = new Map<string, number[]>();
  const liftFrames = new Map<string, number[]>();
  const lostFrames = new Map<string, number[]>();
  const pushEvent = (map: Map<string, number[]>, key: string, frame: number): void => {
    const list = map.get(key);
    if (list) list.push(frame);
    else map.set(key, [frame]);
  };
  for (const sample of ctx.samples) {
    for (const ev of sample.events) {
      const plant = /^plant:(.+)$/.exec(ev);
      const lift = /^lift:(.+)$/.exec(ev);
      const lost = /^lost:(.+)$/.exec(ev);
      if (plant) pushEvent(plantFrames, plant[1]!, sample.frame);
      if (lift) pushEvent(liftFrames, lift[1]!, sample.frame);
      if (lost) pushEvent(lostFrames, lost[1]!, sample.frame);
    }
  }
  const eventFramesOf = (map: Map<string, number[]>, anchorId: string): number[] | undefined => {
    const merged: number[] = [];
    for (const name of eventNamesOf(anchorId)) merged.push(...(map.get(name) ?? []));
    return merged.length > 0 ? merged.sort((a, b) => a - b) : undefined;
  };
  /**
   * 这一案到底有没有接触事件链：整个采样里一个 plant / lift / lost 都没有 = 事件对齐无从做起（不是缺陷，但要写在结论里，
   * 不能悄悄当通过）。有链之后，「这只脚一个 lift 事件都没有」就不是「没法对齐」，而是两条观察链互相矛盾——那是漏判点，
   * 必须 FAIL（2026-12-15 补：以前只有 lifts 存在时才查，整只脚缺 lift 事件会被静默放行）。
   */
  const hasEventChain = plantFrames.size + liftFrames.size + lostFrames.size > 0;

  const failFrames: number[] = [];
  const reasons: string[] = [];
  const fail = (frame: number, reason: string): void => {
    if (!failFrames.includes(frame)) failFrames.push(frame);
    if (reasons.length < 6) reasons.push(`frame ${frame}: ${reason}`);
  };

  const windowsByFoot = new Map<string, WindowRec[]>();
  const open = new Map<string, { startFrame: number; lastX: number; lastY: number; drift: number }>();
  let missingAnchorFrame: number | undefined;
  let anyWindow = false;

  const closeWindow = (foot: string, endFrame: number, reason: 'lift' | 'end'): void => {
    const w = open.get(foot);
    if (!w) return;
    open.delete(foot);
    const rec: WindowRec = { foot, startFrame: w.startFrame, endFrame, drift: w.drift };
    (windowsByFoot.get(foot) ?? windowsByFoot.set(foot, []).get(foot)!).push(rec);
    anyWindow = true;
    if (rec.drift > maxDrift) {
      const nth = windowsByFoot.get(foot)!.length;
      fail(rec.endFrame, `Support window #${nth} of "${foot}" drifted ${rec.drift.toFixed(3)}u over frames ${rec.startFrame}..${rec.endFrame} (limit ${maxDrift}u per window)`);
    }
    // 事件一致性：声明了事件链的脚，窗起止必须落在事件的 ±eventTol 帧
    const plants = eventFramesOf(plantFrames, foot);
    if (plants && plants.length > 0 && !plants.some((f) => Math.abs(f - rec.startFrame) <= eventTol)) {
      fail(rec.startFrame, `Support window of "${foot}" opens at frame ${rec.startFrame} but no plant event within ${eventTol} frame(s) (plants at ${plants.slice(0, 6).join(', ')})`);
    } else if (!plants && hasEventChain) {
      fail(rec.startFrame, `Support window of "${foot}" opens at frame ${rec.startFrame} but the contact event chain has no plant event for this foot at all`);
    }
    // 窗尾只有「真的抬起来了」才要求 lift 事件：
    // - 采样结束时还开着的窗是按 end 合上的（接触探针自己的 endReason 也是 'end'），窗尾不是一次抬起；
    // - 窗尾这一帧脚从观察里消失（探针记 lost:<foot>）也不是抬起——以前会被当 lift 硬要 lift 事件（误判）。
    // 两种情况照旧计入、照旧查漂移与 plant 对齐。
    const lostAtEnd = eventFramesOf(lostFrames, foot)?.some((f) => Math.abs(f - endFrame) <= eventTol) ?? false;
    const needsLiftEvent = reason === 'lift' && !lostAtEnd;
    const lifts = eventFramesOf(liftFrames, foot);
    if (needsLiftEvent && lifts && lifts.length > 0 && !lifts.some((f) => Math.abs(f - rec.endFrame) <= eventTol)) {
      fail(rec.endFrame, `Support window of "${foot}" closes at frame ${rec.endFrame} but no lift event within ${eventTol} frame(s) (lifts at ${lifts.slice(0, 6).join(', ')})`);
    } else if (needsLiftEvent && !lifts && hasEventChain) {
      fail(rec.endFrame, `Support window of "${foot}" closes at frame ${rec.endFrame} because the foot lifted, but the contact event chain has no lift event for this foot at all`);
    }
  };

  for (const sample of ctx.samples) {
    const groundedList = sample.state.groundedFeet;
    const inContact = (footId: string): boolean =>
      Array.isArray(groundedList) ? (groundedList as readonly string[]).includes(footId) : sample.state.grounded === true;
    for (const footId of footIds) {
      if (!inContact(footId)) {
        closeWindow(footId, sample.frame, 'lift');
        continue;
      }
      const foot = findAnchor(sample.anchors, footId);
      if (!foot) {
        missingAnchorFrame = sample.frame;
        continue;
      }
      if (!Number.isFinite(foot.p.x) || !Number.isFinite(foot.p.y)) {
        fail(sample.frame, `Support foot "${footId}" has a non-finite coordinate`);
        continue;
      }
      const w = open.get(footId);
      if (!w) {
        open.set(footId, { startFrame: sample.frame, lastX: foot.p.x, lastY: foot.p.y, drift: 0 });
      } else {
        w.drift += Math.hypot(foot.p.x - w.lastX, foot.p.y - w.lastY);
        w.lastX = foot.p.x;
        w.lastY = foot.p.y;
      }
    }
  }
  // 采样结束还开着的窗：按最后一帧合上（reason = 'end'：窗尾不是一次抬起，不要求 lift 事件）
  const lastFrame = ctx.samples[ctx.samples.length - 1]!.frame;
  for (const footId of [...open.keys()]) closeWindow(footId, lastFrame, 'end');

  if (missingAnchorFrame !== undefined) {
    return { id, verdict: 'BLOCKED', metric: 'support_window_drift', unit: 'world', frameIds: [missingAnchorFrame], reason: `A foot is in contact but has no anchor at frame ${missingAnchorFrame}` };
  }
  if (!anyWindow) {
    return { id, verdict: 'BLOCKED', frameIds: [], reason: 'No support window observed for any declared foot' };
  }
  if (requirePerFoot) {
    for (const footId of footIds) {
      if ((windowsByFoot.get(footId) ?? []).length === 0) {
        fail(lastFrame, `Foot "${footId}" never touched the ground in the whole sample (floating limb)`);
      }
    }
  }

  let maxWindowDrift = 0;
  let windowCount = 0;
  for (const recs of windowsByFoot.values()) {
    for (const r of recs) {
      windowCount++;
      if (r.drift > maxWindowDrift) maxWindowDrift = r.drift;
    }
  }

  return {
    id,
    verdict: failFrames.length > 0 ? 'FAIL' : 'PASS',
    metric: 'support_window_drift',
    actual: Number(maxWindowDrift.toFixed(4)),
    limit: maxDrift,
    unit: 'world',
    frameIds: failFrames,
    reason:
      failFrames.length > 0
        ? `Support window structure violated: ${reasons.join('; ')}`
        : `${windowCount} support window(s) over ${footIds.length} foot/feet, max per-window drift ${maxWindowDrift.toFixed(3)}u` +
          (hasEventChain ? '' : ' (no plant / lift / lost events in this sample: window-vs-event alignment was not applicable)'),
  };
};
