/**
 * 50 号 §5：公共自动门——纯状态机，零 DOM。
 *
 * closed → opening → open →（没人后再等一会儿）closing → closed。
 * - 感应的是角色真实站的位置：门洞里有人，或者两侧感应距离里有人正朝门走；
 * - 跑步 184 u/s 时 60 u 只有 0.326 秒，比开门的 0.35 秒还短，所以按速度加一段提前量，人到门口门已经开了；
 * - 关门途中感应到有人立刻反向打开，不夹人、不夹动物、不夹推车；
 * - 被权限锁住时不感应，开着也会关上；门在拓扑上一直可走（条件边），走到等待点才真的等它开。
 *
 * 每个门只在状态或开合度跨档时才需要更新画面；这里不做定时器，由场景的唯一一次 tick 来推。
 */
export interface AutoDoorDef {
  readonly id: string;
  /** 门线中点：竖直时 x 固定；斜门线按 y 线性偏移，x(y) = x + (y − 中点) × slant */
  readonly x: number;
  readonly y1: number;
  readonly y2: number;
  /** 门线斜率 dx/dy（省略 / 0 = 竖直门线；公共 API 保留可选斜率） */
  readonly slant?: number;
  /** 两侧的感应距离（世界单位） */
  readonly sensor: number;
  /** 贴近门洞时无需预先规划穿门路线。离开更宽的保持区才开始倒计时。 */
  readonly nearDistance: number;
  readonly releaseDistance: number;
  readonly openMs: number;
  readonly closeMs: number;
  /** 最后一个人离开后，再开多久才关 */
  readonly holdMs: number;
  /** 开到这个程度就能过（0..1） */
  readonly passableAt: number;
  /** 按速度加的提前量：提前距离 = lead × 速度 / 100 */
  readonly lead: number;
  /** 门洞里算「有人在门里」的半宽（门线左右各多少） */
  readonly clearanceHalfWidth: number;
}

export type AutoDoorPhase = 'closed' | 'opening' | 'open' | 'closing';

export interface AutoDoorState {
  readonly phase: AutoDoorPhase;
  /** 0 = 关着，1 = 全开 */
  readonly openness: number;
  /** 全开以后还要保持多久才关（毫秒） */
  readonly holdLeftMs: number;
}

/** 门附近的一个角色：站在哪、朝哪边走（+1 往右、−1 往左、0 没在走）、走多快（世界单位 / 秒） */
export interface DoorActor {
  readonly x: number;
  readonly y: number;
  readonly heading: -1 | 0 | 1;
  readonly speed: number;
}

/** 施工默认值：门洞 120、两侧感应 60、开 0.35 秒、关 0.4 秒、无人 2 秒后关 */
export const AUTO_DOOR_DEFAULTS: Readonly<Omit<AutoDoorDef, 'id' | 'x' | 'y1' | 'y2'>> = {
  sensor: 60,
  nearDistance: 28,
  releaseDistance: 36,
  openMs: 350,
  closeMs: 400,
  holdMs: 2000,
  passableAt: 0.6,
  lead: 12,
  clearanceHalfWidth: 16,
};

export function createAutoDoorDef(over: Pick<AutoDoorDef, 'id' | 'x' | 'y1' | 'y2'> & Partial<AutoDoorDef>): AutoDoorDef {
  return { ...AUTO_DOOR_DEFAULTS, ...over };
}

export const createAutoDoorState = (): AutoDoorState => ({ phase: 'closed', openness: 0, holdLeftMs: 0 });

const inOpening = (def: AutoDoorDef, y: number): boolean => y >= def.y1 && y <= def.y2;

/** 门线在高度 y 处的世界 x：slant 省略或 0 时就是竖直门线 x。 */
export function doorLineX(def: Pick<AutoDoorDef, 'x' | 'y1' | 'y2' | 'slant'>, y: number): number {
  const slant = def.slant ?? 0;
  return slant === 0 ? def.x : def.x + (y - (def.y1 + def.y2) / 2) * slant;
}

/** 这个人在不在门洞里（正在通过）：关门不能夹到他 */
export function isInsideDoorway(def: AutoDoorDef, actor: DoorActor): boolean {
  return Math.abs(actor.x - doorLineX(def, actor.y)) <= def.clearanceHalfWidth && inOpening(def, actor.y);
}

/** 这个人是不是正在朝门走、并且已经进感应范围（含按速度加的提前量） */
export function isApproachingDoor(def: AutoDoorDef, actor: DoorActor): boolean {
  if (actor.heading === 0 || !inOpening(def, actor.y)) return false;
  const toward = (doorLineX(def, actor.y) - actor.x) * actor.heading;
  if (toward <= 0) return false;
  return toward <= def.sensor + (def.lead * actor.speed) / 100;
}

/** 在开口投影内按到斜轨的法向距离判定。只负责感应，不能替代权限、占用与过门预约。 */
export function nearDoor(def: AutoDoorDef, actor: { x: number; y: number }, open: boolean): boolean {
  if (!inOpening(def, actor.y)) return false;
  const distance = Math.abs(actor.x - doorLineX(def, actor.y));
  return distance <= (open ? def.releaseDistance : def.nearDistance) * Math.hypot(1, def.slant ?? 0);
}

/** 有人需要这扇门开着吗：门洞里有人，或者有人正朝它走 */
export function doorWanted(def: AutoDoorDef, actors: readonly DoorActor[], open = false): boolean {
  for (const actor of actors) if (isInsideDoorway(def, actor) || nearDoor(def, actor, open) || isApproachingDoor(def, actor)) return true;
  return false;
}

/** 能过了吗：开合度够了 */
export function doorPassable(state: AutoDoorState, def: AutoDoorDef): boolean {
  return state.openness >= def.passableAt;
}

/** 画面要换了吗：状态变了，或者开合度跨过了 5% 的一格 */
export function doorVisualKey(state: AutoDoorState): string {
  return `${state.phase}:${Math.round(state.openness * 20)}`;
}

/** 推一帧 */
export function stepAutoDoor(prev: AutoDoorState, def: AutoDoorDef, actors: readonly DoorActor[], dtMs: number, locked = false): AutoDoorState {
  const dt = Math.max(0, dtMs);
  let s: AutoDoorState = prev;
  if (locked) {
    // 被锁住：不感应，开着就关；但门洞里还有人在通过时不动它，等他出去了再关（安全退出永远放行）
    if (s.openness <= 0) return s.phase === 'closed' ? s : { phase: 'closed', openness: 0, holdLeftMs: 0 };
    if (actors.some((actor) => isInsideDoorway(def, actor))) return s;
    const openness = Math.max(0, s.openness - dt / def.closeMs);
    return openness <= 0 ? { phase: 'closed', openness: 0, holdLeftMs: 0 } : { phase: 'closing', openness, holdLeftMs: 0 };
  }
  const wanted = doorWanted(def, actors, prev.phase === 'open' || prev.phase === 'opening');
  switch (s.phase) {
    case 'closed':
      if (!wanted || dt <= 0) return s;
      s = { phase: 'opening', openness: 0, holdLeftMs: 0 };
      break;
    case 'opening':
      break;
    case 'open':
      if (wanted) return s.holdLeftMs === def.holdMs ? s : { ...s, holdLeftMs: def.holdMs };
      break;
    case 'closing':
      // 关门途中有人来：立刻反向打开（防夹）
      if (wanted) s = { phase: 'opening', openness: s.openness, holdLeftMs: 0 };
      break;
  }
  switch (s.phase) {
    case 'opening': {
      const openness = s.openness + dt / def.openMs;
      return openness >= 1 ? { phase: 'open', openness: 1, holdLeftMs: def.holdMs } : { phase: 'opening', openness, holdLeftMs: 0 };
    }
    case 'open': {
      const left = s.holdLeftMs - dt;
      return left > 0 ? { ...s, holdLeftMs: left } : { phase: 'closing', openness: 1, holdLeftMs: 0 };
    }
    case 'closing': {
      const openness = Math.max(0, s.openness - dt / def.closeMs);
      return openness <= 0 ? { phase: 'closed', openness: 0, holdLeftMs: 0 } : { phase: 'closing', openness, holdLeftMs: 0 };
    }
    default:
      return s;
  }
}

/** 等待点：走到门前的这一侧、离门线一点点的地方停下等门开（x 在门线哪一侧看 from.x） */
export function doorWaitPoint(def: AutoDoorDef, from: { x: number; y: number }, gap = 12): { x: number; y: number } {
  const margin = 10;
  const y = Math.max(def.y1 + margin, Math.min(def.y2 - margin, from.y));
  const side = from.x < doorLineX(def, from.y) ? -gap : gap;
  return { x: doorLineX(def, y) + side, y };
}

/** 从 a 到 b 这一段路要不要穿过这扇门（穿过门线上 y1..y2 的开口） */
export function pathCrossesDoor(def: AutoDoorDef, a: { x: number; y: number }, b: { x: number; y: number }): boolean {
  const sa = a.x - doorLineX(def, a.y);
  const sb = b.x - doorLineX(def, b.y);
  if (sa === 0 || sb === 0 || (sa < 0) === (sb < 0)) return false;
  const t = sa / (sa - sb);
  const y = a.y + (b.y - a.y) * t;
  return y >= def.y1 && y <= def.y2;
}

/** 一整条路（起点 + 各个路径点）会不会穿过这扇门；穿过时它在第几段 */
export function routeThroughDoor(def: AutoDoorDef, start: { x: number; y: number }, path: readonly { x: number; y: number }[]): boolean {
  let from = start;
  for (const to of path) {
    if (pathCrossesDoor(def, from, to)) return true;
    from = to;
  }
  return false;
}

/** 人离门线多近算「已经走到门前」：门还没开够时就在这里停下等（门洞半宽 16，再留 8） */
export const DOOR_WAIT_GAP = 24;

/**
 * 这个人这一帧要不要停在门前等门：剩下的路要穿这扇门、门还没开到能过、而且人已经走到门前。
 * 等门只是这一帧不给他时间（路线、目的地都不动），门开够了接着走；他站在门前还在朝门走，门就继续为他开。
 */
export function waitsForDoor(
  def: AutoDoorDef,
  state: AutoDoorState,
  actor: { x: number; y: number },
  path: readonly { x: number; y: number }[],
  gap: number = DOOR_WAIT_GAP,
): boolean {
  if (doorPassable(state, def)) return false;
  if (!path.length || !routeThroughDoor(def, actor, path)) return false;
  return Math.abs(actor.x - doorLineX(def, actor.y)) <= gap;
}

/** 门这边的人要过去，得在哪一段门洞里过（用来把路线夹到开口范围内） */
export function clampToOpening(def: AutoDoorDef, y: number, margin = 10): number {
  return Math.max(def.y1 + margin, Math.min(def.y2 - margin, y));
}

/** The door state machine works along x. Horizontal openings swap the world axes. */
export function doorLocalFrame(axis: 'x' | 'y') {
  const transform = axis === 'x'
    ? (point: { x: number; y: number }) => point
    : (point: { x: number; y: number }) => ({ x: point.y, y: point.x });
  return { toLocal: transform, toWorld: transform };
}
