/**
 * 60 号 §5 D11 的状态机观察：按时间戳记录状态转移和事件，再按「期望事件」核对顺序、次数和取消。
 *
 * - createStateTracker：adapter 每帧把观察到的真实状态（门的 closed / opening / open…、拿放的 idle / holding…）和事件交给它，
 *   它记下 from > to 的转移（帧号、毫秒），并把这一帧新增的事件交回去放进 FrameSample.events；
 * - checkStateSequence：纯函数，对一串观察到的事件核对期望：每个事件出现几次、是否按顺序、开始之后是完成还是取消——
 *   既没完成也没取消是半状态，没开始就完成是提前完成，两者都出现是重复提交。全部是观察对观察，不读生产状态机的内部字段。
 */
import type { ProbeResult, Verdict } from '../core/types.js';

export interface ObservedEvent {
  readonly event: string;
  readonly frame: number;
  readonly tMs: number;
}

export interface StateTransition {
  readonly from: string;
  readonly to: string;
  readonly frame: number;
  readonly tMs: number;
}

export interface StateTracker {
  readonly current: string;
  readonly transitions: readonly StateTransition[];
  readonly events: readonly ObservedEvent[];
  /** 记一帧：状态变了记转移（事件名 state:<from>><to>），再记这帧的事件；返回这一帧新增、应写进 FrameSample.events 的事件 */
  observe(frame: number, tMs: number, state: string, events?: readonly string[]): string[];
  reset(initialState: string): void;
}

export function createStateTracker(initialState: string): StateTracker {
  if (typeof initialState !== 'string' || initialState.length === 0) {
    throw new Error('createStateTracker: initialState must be a non-empty string');
  }
  let current = initialState;
  const transitions: StateTransition[] = [];
  const events: ObservedEvent[] = [];
  let lastFrame = -1;
  return {
    get current() {
      return current;
    },
    get transitions() {
      return transitions;
    },
    get events() {
      return events;
    },
    observe(frame, tMs, state, frameEvents) {
      if (!Number.isInteger(frame) || frame < 0 || !Number.isFinite(tMs) || tMs < 0) {
        throw new Error(`StateTracker.observe: frame ${String(frame)} / tMs ${String(tMs)} must be a non-negative integer frame and finite tMs`);
      }
      if (frame < lastFrame) {
        throw new Error(`StateTracker.observe: frame ${frame} goes back before ${lastFrame}`);
      }
      if (typeof state !== 'string' || state.length === 0) {
        throw new Error(`StateTracker.observe: state must be a non-empty string at frame ${frame}`);
      }
      lastFrame = frame;
      const added: string[] = [];
      if (state !== current) {
        transitions.push({ from: current, to: state, frame, tMs });
        added.push(`state:${current}>${state}`);
        current = state;
      }
      for (const e of frameEvents ?? []) {
        if (typeof e !== 'string' || e.length === 0) {
          throw new Error(`StateTracker.observe: empty event name at frame ${frame}`);
        }
        events.push({ event: e, frame, tMs });
        added.push(e);
      }
      return added;
    },
    reset(initial) {
      current = initial;
      transitions.length = 0;
      events.length = 0;
      lastFrame = -1;
    },
  };
}

/**
 * 期望事件：字符串 = 恰好 1 次；对象可以改次数（0 = 不得出现）、要求在某个事件之后、
 * 以及这一段的收尾（finish = 完成，cancel = 取消：started 之后两者必须出现且只出现一个）。
 */
export type ExpectedEventSpec =
  | string
  | {
      event: string;
      count?: number;
      after?: string;
      finish?: string;
      cancel?: string;
    };

export interface SequenceError {
  readonly message: string;
  readonly frame: number;
}

export interface SequenceCheck {
  readonly result: ProbeResult;
  readonly errors: readonly SequenceError[];
  /** 出错的帧号（去重、升序）；ProbeResult 没有 frameIds，断言要 frameIds 就从这里取 */
  readonly errorFrames: readonly number[];
  /** 每个期望事件实际出现的次数 */
  readonly matched: ReadonlyMap<string, number>;
  /** 观察到的事件总数（没有任何事件时 result 是 FAIL：没开始的状态机不能算过） */
  readonly observedCount: number;
}

const NO_FRAME = -1;

export function checkStateSequence(
  observed: readonly ObservedEvent[],
  expected: readonly ExpectedEventSpec[],
  opts: { id?: string } = {},
): SequenceCheck {
  const id = opts.id ?? 'state-sequence';
  const specs = expected.map((e) => (typeof e === 'string' ? { event: e, count: 1 } : e));
  const counts = new Map<string, number>();
  const firstAt = new Map<string, number>();
  observed.forEach((o, i) => {
    counts.set(o.event, (counts.get(o.event) ?? 0) + 1);
    if (!firstAt.has(o.event)) firstAt.set(o.event, i);
  });
  const errors: SequenceError[] = [];
  const err = (message: string, frame: number = NO_FRAME): void => {
    errors.push({ message, frame });
  };

  if (observed.length === 0) {
    err('No transition events observed');
  }

  // 1. 次数
  for (const spec of specs) {
    const want = spec.count ?? 1;
    const got = counts.get(spec.event) ?? 0;
    if (got !== want) {
      err(`"${spec.event}" observed ${got} time(s), expected ${want}`, observed.find((o) => o.event === spec.event)?.frame ?? NO_FRAME);
    }
  }

  // 2. 顺序：按期望列表的顺序作为子序列；显式 after 另外要求「第一次出现」在 after 的第一次出现之后
  let cursor = 0;
  let prevEvent: string | undefined;
  for (const spec of specs) {
    if ((spec.count ?? 1) === 0) continue;
    let found = -1;
    for (let i = cursor; i < observed.length; i++) {
      if (observed[i]!.event === spec.event) {
        found = i;
        break;
      }
    }
    if (found < 0) {
      const first = firstAt.get(spec.event);
      if (first !== undefined) err(`"${spec.event}" is out of order (expected after "${prevEvent ?? 'the start'}")`, observed[first]!.frame);
      continue;
    }
    cursor = found + 1;
    prevEvent = spec.event;
  }
  for (const spec of specs) {
    if (spec.after) {
      const a = firstAt.get(spec.after);
      const b = firstAt.get(spec.event);
      if (a !== undefined && b !== undefined && b < a) {
        err(`"${spec.event}" occurs before "${spec.after}"`, observed[b]!.frame);
      }
    }
  }

  // 3. 收尾：每个 started 段落在下一次 started 之前必须恰好出现一个 finish 或 cancel
  for (const spec of specs) {
    if (!spec.finish && !spec.cancel) continue;
    const finish = spec.finish ?? '__none__';
    const cancel = spec.cancel ?? '__none__';
    const startIdx: number[] = [];
    observed.forEach((o, i) => {
      if (o.event === spec.event) startIdx.push(i);
    });
    const stray = observed.find((o, i) => (o.event === finish || o.event === cancel) && (startIdx.length === 0 || i < startIdx[0]!));
    if (stray) err(`"${stray.event}" before any "${spec.event}" (early completion)`, stray.frame);
    startIdx.forEach((start, k) => {
      const end = k + 1 < startIdx.length ? startIdx[k + 1]! : observed.length;
      let finished = -1;
      let cancelled = -1;
      for (let i = start + 1; i < end; i++) {
        const ev = observed[i]!.event;
        if (ev === finish && finished < 0) finished = i;
        if (ev === cancel && cancelled < 0) cancelled = i;
      }
      if (finished >= 0 && cancelled >= 0) {
        err(`"${spec.event}" at frame ${observed[start]!.frame} both finished (${finish}) and was cancelled (${cancel})`, observed[Math.min(finished, cancelled)]!.frame);
      } else if (finished < 0 && cancelled < 0) {
        err(`"${spec.event}" at frame ${observed[start]!.frame} never finished (neither "${finish}" nor "${cancel}"): half state`, observed[start]!.frame);
      }
    });
    // finish / cancel 不能比 started 段多（多出来的是重复提交 / 没开始就结束）
    for (const closing of [finish, cancel]) {
      if (closing === '__none__') continue;
      const closings = counts.get(closing) ?? 0;
      if (closings > startIdx.length) {
        err(`"${closing}" observed ${closings} time(s) but "${spec.event}" only ${startIdx.length}`, observed.find((o) => o.event === closing)?.frame ?? NO_FRAME);
      }
    }
  }

  const verdict: Verdict = errors.length === 0 ? 'PASS' : 'FAIL';
  const errorFrames = Array.from(new Set(errors.map((e) => e.frame).filter((f) => f >= 0))).sort((a, b) => a - b);
  return {
    errors,
    errorFrames,
    matched: new Map(specs.map((s) => [s.event, counts.get(s.event) ?? 0])),
    observedCount: observed.length,
    result: {
      id,
      verdict,
      metric: 'transition_errors',
      actual: errors.length,
      limit: 0,
      unit: 'errors',
      ...(errors.length === 0 ? {} : { reason: errors.map((e) => e.message).join('; ') }),
    },
  };
}
