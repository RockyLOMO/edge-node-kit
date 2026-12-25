/** Shared contact model in logical workbench units. A cancel restores the
 * pre-contact value, including any path or coverage progress already earned. */
export type WorkbenchInputType = 'down' | 'move' | 'hold' | 'up' | 'tap' | 'cancel' | 'assist';
export type ContactPoint = Readonly<{ x: number; y: number }>;
export interface WorkbenchInput {
  readonly type: WorkbenchInputType;
  readonly at: number;
  readonly x?: number;
  readonly y?: number;
  readonly index?: number;
}

export interface ContactState<T> {
  readonly data: T;
  readonly active: boolean;
  readonly point: ContactPoint;
  readonly origin: ContactPoint;
  readonly at: number;
  readonly checkpoint?: T;
}
export type ContactReducer<T> = (state: ContactState<T>, input: WorkbenchInput & ContactPoint) => T;

export function createContact<T>(data: T): ContactState<T> {
  const point = { x: 0, y: 0 };
  return { data, active: false, point, origin: point, at: 0 };
}

/** Captured release and keyboard tap share coordinates. Reject orphan samples,
 * double grabs and help while a finger is still moving an object. */
export function contactInput(
  active: boolean, point: ContactPoint, lastAt: number, input: WorkbenchInput,
): (WorkbenchInput & ContactPoint) | undefined {
  switch (input.type) {
    case 'down':
      if (active || !Number.isFinite(input.x) || !Number.isFinite(input.y)) return;
      break;
    case 'assist': if (active) return; break;
    // Cancellation may be dispatched after a resize with no valid coordinate.
    case 'cancel': return active ? { type: 'cancel', x: point.x, y: point.y, at: lastAt } : undefined;
    case 'move': case 'hold': case 'up': if (!active) return; break;
  }
  const x = input.x ?? point.x, y = input.y ?? point.y;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  return { ...input, at: Number.isFinite(input.at) ? input.at : lastAt, x, y };
}

export function contactTransition<T>(
  state: ContactState<T>, input: WorkbenchInput, reduce: ContactReducer<T>,
): ContactState<T> {
  const sample = contactInput(state.active, state.point, state.at, input);
  if (!sample) return state;
  const { x, y, at, type } = sample;
  const point = { x, y };
  if (type === 'cancel') {
    return { data: state.checkpoint as T, active: false, origin: state.origin, point: state.origin, at };
  }
  const active = type === 'down' || type === 'move' || type === 'hold';
  const origin = state.active ? state.origin : point;
  const data = reduce(state, sample);
  const next = { data, active, point, origin, at };
  return active ? { ...next, checkpoint: state.active ? state.checkpoint : state.data } : next;
}

export function coveredCells(mask: number): number {
  let count = 0;
  for (let v = mask; v; v &= v - 1) count += 1;
  return count;
}

export function segmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l)) : 0;
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

/** Signed shortest rotation across the polar seam. */
export function angleDelta(previous: number, next: number): number {
  let delta = next - previous;
  if (delta > Math.PI) delta -= Math.PI * 2;
  if (delta < -Math.PI) delta += Math.PI * 2;
  return delta * 180 / Math.PI;
}

export interface WorkbenchGrid extends ContactPoint {
  readonly width: number;
  readonly height: number;
  readonly cols: number;
  readonly rows: number;
}

/** Horizontal footprint of a stroke inside a centred contact patch. Clip both
 * axes so fast diagonal swipes do not count travel above or below the patch. */
export function strokeSpan(from: ContactPoint, to: ContactPoint, patch: ContactPoint & { width: number; height: number }) {
  const dx = to.x - from.x, dy = to.y - from.y;
  const left = patch.x - patch.width / 2, right = patch.x + patch.width / 2;
  const top = patch.y - patch.height / 2, bottom = patch.y + patch.height / 2;
  if (Math.max(from.y, to.y) < top || Math.min(from.y, to.y) > bottom) return;
  const enter = dy ? Math.max(0, ((dy > 0 ? top : bottom) - from.y) / dy) : 0;
  const leave = dy ? Math.min(1, ((dy > 0 ? bottom : top) - from.y) / dy) : 1;
  const a = from.x + dx * enter, b = from.x + dx * leave;
  const minX = Math.max(left, Math.min(a, b)), maxX = Math.min(right, Math.max(a, b));
  if (maxX >= minX) return { minX, maxX };
}

/** Clip each stroke against grid boundary crossings. Count the interiors
 * actually visited, even when the browser coalesces several pointer moves. */
export function sweptMask(mask: number, from: ContactPoint, to: ContactPoint, grid: WorkbenchGrid): number {
  const { cols, rows, width, height, x, y } = grid;
  if (cols * rows > 32 || cols <= 0 || rows <= 0 || width <= 0 || height <= 0) return mask;
  const x0 = (from.x - x) * cols / width, y0 = (from.y - y) * rows / height;
  const dx = (to.x - from.x) * cols / width, dy = (to.y - from.y) * rows / height;
  const steps = [0, 1];
  const intersect = (origin: number, delta: number, count: number) => {
    if (!delta) return;
    for (let i = 0; i <= count; i++) {
      const t = (i - origin) / delta;
      if (t > 0 && t < 1) steps.push(t);
    }
  };
  intersect(x0, dx, cols);
  intersect(y0, dy, rows);
  steps.sort((a, b) => a - b);
  const visit = (t: number) => {
    const col = Math.floor(x0 + t * dx), row = Math.floor(y0 + t * dy);
    if (col >= 0 && col < cols && row >= 0 && row < rows) mask |= 1 << (row * cols + col);
  };
  visit(0);
  for (let i = 1; i < steps.length; i++) {
    if (steps[i] > steps[i - 1]) visit((steps[i - 1] + steps[i]) / 2);
  }
  visit(1);
  return mask;
}

/** The next point must lie ahead along this stroke. A reverse pass cannot
 * consume a row of nearby ordered anchors in one event. */
export function advancePath(
  index: number, path: readonly ContactPoint[], from: ContactPoint, to: ContactPoint, radius: number,
): number {
  const dx = to.x - from.x, dy = to.y - from.y;
  const len2 = dx * dx + dy * dy;
  let last = -Infinity;
  while (index < path.length) {
    const p = path[index];
    const projection = (p.x - from.x) * dx + (p.y - from.y) * dy;
    if (projection <= last || segmentDistance(p.x, p.y, from.x, from.y, to.x, to.y) > radius) break;
    last = projection;
    index++;
    if (!len2 || projection >= len2) break;
  }
  return index;
}
