/**
 * 60 号 §5 D05 / D10 的接触探针：按支撑足（多爪）记录接触窗。
 *
 * - 输入全部是观察值：每只脚这一帧的世界坐标和是否撑地（adapter 从生产信号读——脚印采样器、步态相位、爪子是否离地），
 *   以及这一帧真实落下的脚印（生产 FootstepSampler 的输出）。这里不复制步态 / 碰撞逻辑，也不拿 solver 的预期值当观察；
 * - 接触窗：从落地（plant）到抬起（lift）之间的帧与时刻、落地坐标、窗内累计漂移（观察到的脚在窗内走过的路程）、
 *   窗内落过的脚印及所在帧（「落脚同 tick、脚印 ≤ 1 帧」的判定材料）；
 * - 脚在某一帧的列表里消失（不可见 / 被裁掉）时窗口以 lost 结束，不会悄悄留着一只看不见的支撑脚；
 * - 非法的观察（坐标非有限、id 重复）不进接触窗，result 记 BLOCKED 并点名。
 */
import type { Anchor, ProbeResult } from '../core/types.js';

export interface Vec2Like {
  x: number;
  y: number;
}

export type SurfaceKind = 'ground' | 'perch' | 'rest' | 'water' | 'shelter';

export interface ContactSurface {
  kind: SurfaceKind;
  /** 接触面法线（屏幕 / 世界坐标，y 向下）：平地朝上是 (0, -1) */
  normalX: number;
  normalY: number;
}

/** 平地：所有陆地行走、跑步的默认接触面 */
export const GROUND_SURFACE: ContactSurface = { kind: 'ground', normalX: 0, normalY: -1 };

/** 一只脚在这一帧的观察 */
export interface FootObservation {
  id: string;
  /** 脚的世界坐标 */
  x: number;
  y: number;
  /** 这一帧这只脚是否撑地（观察值，不是预期） */
  inContact: boolean;
}

/** 这一帧真实落下的脚印（生产 advanceFootstepSampler 的输出） */
export interface FootstepEvent {
  x: number;
  y: number;
  side: 1 | -1;
  /** 这一枚属于哪只脚；对不上具体脚就不传 */
  footId?: string;
}

export interface ContactFrameInput {
  frame: number;
  tMs: number;
  feet: readonly FootObservation[];
  /** 这帧脚下的接触面（显式给；换面会记 surface:<kind> 事件） */
  surface: ContactSurface;
  footsteps?: readonly FootstepEvent[];
}

export interface FootContact {
  readonly footId: string;
  readonly startFrame: number;
  readonly startMs: number;
  readonly endFrame?: number;
  readonly endMs?: number;
  /** 落地时的世界坐标 */
  readonly plantX: number;
  readonly plantY: number;
  /** 当前（已结束的窗 = 结束时）的世界坐标 */
  x: number;
  y: number;
  /** 窗内累计漂移：脚在窗内实际走过的路程（世界单位） */
  drift: number;
  /** 当前位置离落地点的直线距离 */
  offset: number;
  /** 窗内每枚脚印所在的帧（观察脚印比落地晚几帧） */
  readonly printFrames: readonly number[];
  /** 窗的结束原因；还没结束没有 */
  readonly endReason?: 'lift' | 'lost' | 'end';
}

export interface ContactFrameOutput {
  readonly frame: number;
  readonly tMs: number;
  /** 这一帧撑地的脚 */
  readonly supportFootIds: readonly string[];
  readonly grounded: boolean;
  readonly contactNormal: { x: number; y: number };
  readonly surface: SurfaceKind;
  /** 这一帧开始或结束的窗 + 这一帧的脚印，都是事件（plant:<id> / lift:<id> / lost:<id> / footstep / footstep:<id> / surface:<kind>） */
  readonly events: readonly string[];
  /** 到这一帧为止的全部接触窗（含进行中的） */
  readonly contacts: readonly FootContact[];
  /** 观察合法 = PASS；有非法观察 = BLOCKED 并点名 */
  readonly result: ProbeResult;
}

export interface ContactTracker {
  observe(input: ContactFrameInput): ContactFrameOutput;
  /** 到目前为止的全部接触窗 */
  readonly contacts: readonly FootContact[];
  /** 每只脚见过的最大窗内漂移（D05 的观察输入；阈值由断言定） */
  maxDrift(): ReadonlyMap<string, number>;
  /** 每只脚见过的最大「脚印比落地晚几帧」（D05 脚印 ≤ 1 帧的观察输入） */
  maxPrintLagFrames(): ReadonlyMap<string, number>;
  reset(): void;
}

interface MutableContact {
  footId: string;
  startFrame: number;
  startMs: number;
  endFrame?: number;
  endMs?: number;
  plantX: number;
  plantY: number;
  x: number;
  y: number;
  drift: number;
  offset: number;
  printFrames: number[];
  endReason?: 'lift' | 'lost' | 'end';
}

/** 交给调用方的窗口是不可变拷贝：帧与帧之间互不影响 */
function snapshotContact(c: MutableContact): FootContact {
  return {
    footId: c.footId,
    startFrame: c.startFrame,
    startMs: c.startMs,
    ...(c.endFrame !== undefined ? { endFrame: c.endFrame, endMs: c.endMs, endReason: c.endReason } : {}),
    plantX: c.plantX,
    plantY: c.plantY,
    x: c.x,
    y: c.y,
    drift: c.drift,
    offset: c.offset,
    printFrames: [...c.printFrames],
  };
}

export function createContactTracker(): ContactTracker {
  const active = new Map<string, MutableContact>();
  const all: MutableContact[] = [];
  let surface: ContactSurface | null = null;
  let maxDrift = new Map<string, number>();
  let maxLag = new Map<string, number>();
  let prevFrame = -1;

  const finish = (c: MutableContact, reason: 'lift' | 'lost', frame: number, tMs: number): string => {
    c.endFrame = frame;
    c.endMs = tMs;
    c.endReason = reason;
    return `${reason}:${c.footId}`;
  };

  return {
    observe(input) {
      const events: string[] = [];
      const problems: string[] = [];
      if (!Number.isInteger(input.frame) || input.frame < 0 || !Number.isFinite(input.tMs) || input.tMs < 0) {
        problems.push(`frame ${String(input.frame)} / tMs ${String(input.tMs)} must be a non-negative integer frame and finite tMs`);
      }
      if (input.frame <= prevFrame) {
        problems.push(`frame ${input.frame} is not after ${prevFrame}`);
      }
      prevFrame = input.frame;
      const s = input.surface;
      if (!s || !Number.isFinite(s.normalX) || !Number.isFinite(s.normalY)) {
        problems.push('surface must be given with a finite normal');
      } else if (!surface || surface.kind !== s.kind || surface.normalX !== s.normalX || surface.normalY !== s.normalY) {
        if (surface) events.push(`surface:${s.kind}`);
        surface = s;
      }

      const seen = new Set<string>();
      const valid: FootObservation[] = [];
      for (const foot of input.feet) {
        if (!foot || typeof foot.id !== 'string' || foot.id.length === 0) {
          problems.push('a foot has no id');
          continue;
        }
        if (seen.has(foot.id)) {
          problems.push(`${foot.id}: duplicate foot id in frame ${input.frame}`);
          continue;
        }
        seen.add(foot.id);
        if (!Number.isFinite(foot.x) || !Number.isFinite(foot.y)) {
          problems.push(`${foot.id}: non-finite world position at frame ${input.frame}`);
          continue;
        }
        valid.push(foot);
      }

      const supportFootIds: string[] = [];
      for (const foot of valid) {
        let c = active.get(foot.id);
        if (foot.inContact) {
          supportFootIds.push(foot.id);
          if (!c) {
            c = {
              footId: foot.id,
              startFrame: input.frame,
              startMs: input.tMs,
              plantX: foot.x,
              plantY: foot.y,
              x: foot.x,
              y: foot.y,
              drift: 0,
              offset: 0,
              printFrames: [],
            };
            active.set(foot.id, c);
            all.push(c);
            events.push(`plant:${foot.id}`);
          } else {
            const step = Math.hypot(foot.x - c.x, foot.y - c.y);
            if (step > 1e-12) c.drift += step;
            c.x = foot.x;
            c.y = foot.y;
          }
          c.offset = Math.hypot(c.x - c.plantX, c.y - c.plantY);
          maxDrift.set(foot.id, Math.max(maxDrift.get(foot.id) ?? 0, c.drift));
        } else if (c) {
          events.push(finish(c, 'lift', input.frame, input.tMs));
          active.delete(foot.id);
        }
      }
      // 这一帧没出现的脚：窗口立即以 lost 结束（不保留看不见的支撑脚）
      for (const [id, c] of [...active]) {
        if (!seen.has(id)) {
          events.push(finish(c, 'lost', input.frame, input.tMs));
          active.delete(id);
        }
      }

      for (const print of input.footsteps ?? []) {
        if (!print || !Number.isFinite(print.x) || !Number.isFinite(print.y)) {
          problems.push('a footprint sample has non-finite coordinates');
          continue;
        }
        events.push('footstep');
        const c = print.footId !== undefined ? active.get(print.footId) : undefined;
        if (print.footId !== undefined) {
          events.push(`footstep:${print.footId}`);
          if (c) {
            c.printFrames.push(input.frame);
            maxLag.set(print.footId!, Math.max(maxLag.get(print.footId!) ?? 0, input.frame - c.startFrame));
          }
        }
      }

      return {
        frame: input.frame,
        tMs: input.tMs,
        supportFootIds,
        grounded: supportFootIds.length > 0,
        contactNormal: { x: s?.normalX ?? 0, y: s?.normalY ?? 0 },
        surface: s?.kind ?? 'ground',
        events,
        // 这一帧的窗口快照（拷贝）：之后窗口再变化不会改写已经交出去的帧
        contacts: all.map(snapshotContact),
        result: {
          id: 'contact',
          verdict: problems.length === 0 ? 'PASS' : 'BLOCKED',
          metric: 'feet_observed',
          actual: valid.length,
          limit: input.feet.length,
          unit: 'feet',
          ...(problems.length === 0 ? {} : { reason: `Invalid contact observation at frame ${input.frame}: ${problems.join('; ')}` }),
        },
      };
    },
    get contacts() {
      return all.map(snapshotContact);
    },
    maxDrift: () => new Map(maxDrift),
    maxPrintLagFrames: () => new Map(maxLag),
    reset() {
      // 进行中的窗直接丢弃：重置就是换一趟，不补 end
      active.clear();
      all.length = 0;
      surface = null;
      maxDrift = new Map();
      maxLag = new Map();
      prevFrame = -1;
    },
  };
}

/** 把这一帧的脚变成世界坐标的锚点（每只脚一个，meta 带是否撑地与累计漂移），断言按 id 取 */
export function contactAnchors(
  output: ContactFrameOutput,
  feet: readonly FootObservation[],
  ownerId: string,
  prefix = 'support_foot_',
): Anchor[] {
  const byId = new Map(output.contacts.filter((c) => c.endReason === undefined).map((c) => [c.footId, c]));
  return feet.map((foot) => {
    const c = byId.get(foot.id);
    return {
      id: `${prefix}${foot.id}`,
      p: { x: foot.x, y: foot.y, space: 'world' as const },
      ownerId,
      visible: foot.inContact,
      meta: { footId: foot.id, inContact: foot.inContact, drift: c?.drift ?? 0, offset: c?.offset ?? 0 },
    };
  });
}
