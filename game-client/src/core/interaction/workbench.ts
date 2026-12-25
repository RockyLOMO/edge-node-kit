import type { KitchenAction, KitchenStep } from '../../../../shared/kitchen/kitchenRecipes';
import { angleDelta, contactInput, coveredCells as pop, segmentDistance, type WorkbenchInput } from './workbenchContact';

export type { WorkbenchInput, WorkbenchInputType } from './workbenchContact';

/** Mutable contact model; copied on every transition so callers can checkpoint states. */
export interface WorkbenchData {
  assists: number; count: number; total: number; moved: number; mask: number; stage: number; phase: number;
  dir: number; sign: number; aux: number; anchorX: number; anchorY: number; lastX: number; lastY: number;
  lastAt: number; prevAngle: number; peakDist: number; peakY: number; minX: number; maxX: number;
  rate: number; water: number;
}

export interface WorkbenchState {
  readonly step: KitchenStep;
  readonly action: KitchenAction;
  readonly variant: string;
  readonly progress: number;
  readonly done: boolean;
  readonly canFinish: boolean;
  readonly active: boolean;
  readonly x: number;
  readonly y: number;
  readonly contact: { readonly x: number; readonly y: number } | null;
  readonly cuts: number;
  readonly pieces: number;
  readonly angle: number;
  readonly covered: number;
  readonly amount: number;
  readonly waterOn: boolean;
  readonly assistCount: number;
  readonly data: WorkbenchData;
  readonly rollback?: WorkbenchData;
}

interface Rule {
  assists: number; baseCuts: number; maxCuts: number; pulls: number; strips: number; rounds: number;
  strokes: number; distance: number; duration: number; finish: number; angle: number; maxAngle: number;
  push: number; pull: number; open: boolean; timed: boolean; pullTake: boolean;
}

const EPS = 1e-6;
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const ge = (v: number, need: number) => v >= need - EPS;
const le = (v: number, need: number) => v <= need + EPS;
const within = (x: number, y: number) => Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) <= 230 && Math.abs(y) <= 190;
const copy = (d: WorkbenchData): WorkbenchData => ({ ...d });

function markCells(d: WorkbenchData, ax: number, ay: number, bx: number, by: number): void {
  const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 12));
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps, x = ax + (bx - ax) * t, y = ay + (by - ay) * t;
    if (within(x, y)) d.mask |= 1 << ((y < -20 ? 0 : y > 20 ? 2 : 1) * 3 + (x < -20 ? 0 : x > 20 ? 2 : 1));
  }
}

function parse(step: KitchenStep): Rule {
  const v = step.variant ?? '';
  const n = (re: RegExp, fallback: number) => { const m = re.exec(v); return m ? Number(m[1]) : fallback; };
  const base: Rule = {
    assists: 2, baseCuts: 3, maxCuts: 3, pulls: 1, strips: 1, rounds: 1, strokes: 1, distance: 64,
    duration: 0, finish: 1, angle: 540, maxAngle: 540, push: 70, pull: 50, open: true, timed: false, pullTake: false,
  };
  switch (step.action) {
    case 'take': {
      const m = /2x(\d+)px/.exec(v);
      return m ? { ...base, distance: Number(m[1]), pulls: 2, pullTake: true } : base;
    }
    case 'wash': return { ...base, assists: 4, duration: 900, distance: 60 };
    case 'cut': {
      if (/single-cut/.test(v)) return { ...base, baseCuts: 1, maxCuts: 1, assists: 1, distance: 72 };
      const maxCuts = /5cuts|or-6|6pieces/.test(v) ? 5 : 3;
      return { ...base, maxCuts, assists: maxCuts, distance: 72 };
    }
    case 'crack': return { ...base, assists: 4 };
    case 'stir': {
      const m = /(?:stir|toss|whisk):(\d+)(?:-(\d+))?/.exec(v), min = m ? Number(m[1]) : 540;
      const max = m && m[2] ? Number(m[2]) : /900/.test(v) ? 900 : min;
      return { ...base, angle: min, maxAngle: max, assists: Math.max(1, Math.round(max / 90)) };
    }
    case 'pour': {
      const finish = /line-80-100/.test(v) ? 0.8 : 1;
      return { ...base, finish, assists: 2 + Math.ceil(finish / 0.25 - 1e-9), duration: 1200 };
    }
    case 'peel': {
      const strips = /3strips/.test(v) ? 3 : 1;
      return { ...base, strips, assists: strips, distance: n(/(\d+)px/, 84) };
    }
    case 'spread': return { ...base, assists: 6 };
    case 'rotate': return { ...base, distance: n(/-(\d+)(?:;|$)/, 55), assists: 1, open: !/-off-|-close-/.test(v) };
    case 'squeeze': return { ...base, duration: 600, distance: 44 };
    case 'knead': {
      const rounds = /3rounds/.test(v) ? 3 : 1;
      return { ...base, rounds, assists: rounds * 2 };
    }
    case 'flip': return { ...base, distance: n(/flip:(\d+)px/, 80) };
    case 'heat': {
      const m = /fry-(\d+)x(\d+)px/.exec(v);
      return m
        ? { ...base, strokes: Number(m[1]), distance: Number(m[2]), assists: Number(m[1]) }
        : { ...base, duration: step.durationMs ?? n(/(\d+)ms/, 4000), timed: true };
    }
    case 'blend': return { ...base, duration: step.durationMs ?? n(/(\d+)ms/, 1500) };
    default: return base;
  }
}

function ready(step: KitchenStep, rule: Rule, d: WorkbenchData): boolean {
  switch (step.action) {
    case 'take': return rule.pullTake ? d.count >= rule.pulls : d.stage >= 2;
    case 'wash': return pop(d.mask & 7) >= 3 && ge(d.total, rule.duration) && ge(d.moved, rule.distance);
    case 'cut': return d.count >= rule.baseCuts;
    case 'crack': return d.stage >= 2;
    case 'stir': return ge(d.total, rule.angle);
    case 'pour': return ge(d.total, rule.finish);
    case 'peel': return d.count >= rule.strips;
    case 'spread': return pop(d.mask & 0x1ff) >= 6;
    case 'rotate': return rule.open ? ge(d.total, rule.distance) || le(d.moved, -rule.distance) : le(d.total, -rule.distance) || ge(d.moved, rule.distance);
    case 'squeeze': return ge(d.total, rule.duration) || ge(d.moved, rule.distance);
    case 'knead': return d.total >= rule.rounds * 2;
    case 'flip': return d.phase === 1 && ge(d.moved, rule.distance);
    case 'heat': return rule.timed ? ge(d.total, rule.duration) : d.count >= rule.strokes;
    case 'blend': return ge(d.total, rule.duration);
    case 'scoop': case 'place': return d.stage >= 2;
    default: return false;
  }
}

function progressOf(step: KitchenStep, rule: Rule, d: WorkbenchData, active: boolean): number {
  switch (step.action) {
    case 'take':
      if (rule.pullTake) return clamp((d.count + clamp(d.moved / rule.distance, 0, 1)) / rule.pulls, 0, 1);
      return d.stage >= 2 ? 1 : d.stage === 1 ? 0.5 : active ? clamp(d.moved / rule.distance, 0, 0.95) : 0;
    case 'wash': return clamp(Math.min(d.total / rule.duration, d.moved / rule.distance, pop(d.mask & 7) / 3), 0, 1);
    case 'cut': return clamp(d.count / rule.baseCuts, 0, 1);
    case 'crack':
      return d.stage >= 3 ? 1 : d.stage === 2 ? 0.7 + 0.3 * clamp(d.moved / 50, 0, 1)
        : d.stage === 1 ? 0.4 + 0.3 * clamp(d.moved / rule.distance, 0, 1) : 0.2 * Math.min(2, d.count);
    case 'stir': return clamp(d.total / rule.angle, 0, 1);
    case 'pour': return clamp(d.total / rule.finish, 0, 1);
    case 'peel': {
      const part = active && d.aux === 0 && d.anchorY <= 60 ? clamp((d.lastY - d.anchorY) / rule.distance, 0, 1) : 0;
      return clamp((d.count + part) / rule.strips, 0, 1);
    }
    case 'spread': return clamp(pop(d.mask & 0x1ff) / 6, 0, 1);
    case 'rotate': return clamp(Math.max((rule.open ? d.total : -d.total) / rule.distance, (rule.open ? -d.moved : d.moved) / rule.distance), 0, 1);
    case 'squeeze': return clamp(Math.max(d.total / rule.duration, d.moved / rule.distance), 0, 1);
    case 'knead': return clamp((d.total + (d.phase === 0 ? clamp(d.peakDist / rule.push, 0, 1) : clamp(d.moved / rule.pull, 0, 1))) / (rule.rounds * 2), 0, 1);
    case 'flip': return d.phase === 1 ? clamp(d.moved / rule.distance, 0, 1) : 0;
    case 'heat': return rule.timed ? clamp(d.total / rule.duration, 0, 1) : clamp(d.count / rule.strokes, 0, 1);
    case 'blend': return clamp(d.total / rule.duration, 0, 1);
    case 'scoop': case 'place':
      return d.stage >= 2 ? 1 : d.stage === 1 ? 0.5 : active ? clamp(d.moved / rule.distance, 0, 0.95) : 0;
    default: return 0;
  }
}

function build(step: KitchenStep, rule: Rule, d: WorkbenchData, active: boolean, rollback: WorkbenchData | undefined, x: number, y: number, done: boolean): WorkbenchState {
  return {
    step, action: step.action, variant: step.variant ?? '', progress: done ? 1 : clamp(progressOf(step, rule, d, active), 0, 1),
    done, canFinish: done || ready(step, rule, d), active, x, y, contact: active ? { x, y } : null,
    cuts: step.action === 'cut' ? d.count : 0, pieces: step.action === 'cut' && d.count > 0 ? Math.min(6, d.count + 1) : 0,
    angle: step.action === 'stir' ? d.total : 0, covered: step.action === 'spread' ? pop(d.mask & 0x1ff) : 0,
    amount: step.action === 'pour' ? d.total : 0, waterOn: step.action === 'wash' && d.water === 1,
    assistCount: d.assists, data: d, ...(rollback ? { rollback } : {}),
  };
}

function applySample(step: KitchenStep, rule: Rule, d: WorkbenchData, x: number, y: number, at: number, release: boolean): void {
  const dt = Math.max(0, at - d.lastAt);
  d.lastAt = at;
  switch (step.action) {
    case 'wash':
      if (!within(x, y)) { d.lastX = x; d.lastY = y; break; }
      if (d.water) {
        d.total = Math.min(rule.duration, d.total + dt);
        d.moved = Math.min(rule.distance, d.moved + Math.hypot(x - d.lastX, y - d.lastY));
        if (ge(d.moved, 20)) d.mask |= 1;
        if (ge(d.moved, 40)) d.mask |= 2;
        if (ge(d.moved, 60)) d.mask |= 4;
      }
      d.lastX = x; d.lastY = y; break;
    case 'stir': {
      const r = Math.hypot(x, y);
      if (r < 36 - EPS || r > 152 + EPS) { d.prevAngle = NaN; d.lastX = x; d.lastY = y; break; }
      const a = Math.atan2(y, x);
      if (Number.isFinite(d.prevAngle)) {
        const deg = angleDelta(d.prevAngle, a);
        if (le(Math.abs(deg), 75)) {
          const mag = Math.abs(deg), s = deg > 0 ? 1 : -1;
          if (mag > 1e-9) {
            if (d.dir === 0 || d.dir === s) { d.dir = s; d.total += mag; }
            else if (mag >= d.total) { const left = mag - d.total; d.total = left; d.dir = left > 1e-9 ? s : 0; }
            else d.total -= mag;
            d.total = Math.min(rule.maxAngle, d.total);
          }
          d.prevAngle = a;
        }
      } else d.prevAngle = a;
      d.lastX = x; d.lastY = y; break;
    }
    case 'pour':
      if (!within(x, y)) { d.rate = 0; d.lastX = x; d.lastY = y; break; }
      d.total = clamp(d.total + dt * d.rate / rule.duration, 0, 1);
      if (!release) {
        let polar = 0;
        if (Math.hypot(d.anchorX, d.anchorY) > 20) {
          polar = angleDelta(Math.atan2(d.anchorY, d.anchorX), Math.atan2(y, x));
        }
        const tilt = clamp(Math.max(y - d.anchorY, polar, 0), 0, 80);
        d.moved = tilt;
        d.rate = tilt < 35 ? 0 : clamp(0.1 + 0.9 * (tilt - 35) / 45, 0, 1);
      }
      d.lastX = x; d.lastY = y; break;
    case 'heat':
      if (rule.timed) {
        if (within(x, y)) d.total = Math.min(rule.duration, d.total + dt);
        d.lastX = x; d.lastY = y; break;
      }
      if (!within(x, y)) { d.sign = 0; d.moved = 0; d.aux = 0; d.lastX = x; d.lastY = y; break; }
      {
        const dx = x - d.lastX;
        if (Math.abs(dx) > 1e-6) {
          const s = dx > 0 ? 1 : -1;
          if (d.sign !== s) { d.sign = s; d.moved = Math.abs(dx); d.aux = 0; d.minX = Math.min(d.lastX, x); d.maxX = Math.max(d.lastX, x); }
          else { d.moved += Math.abs(dx); d.minX = Math.min(d.minX, x); d.maxX = Math.max(d.maxX, x); }
          if (!d.aux && ge(d.moved, rule.distance) && le(d.minX, 0) && ge(d.maxX, 0)) { d.count = Math.min(rule.strokes, d.count + 1); d.aux = 1; }
        }
      }
      d.lastX = x; d.lastY = y; break;
    case 'blend':
      if (within(x, y)) d.total = Math.min(rule.duration, d.total + dt);
      d.lastX = x; d.lastY = y; break;
    case 'squeeze':
      if (within(x, y)) {
        d.total = Math.min(rule.duration, d.total + dt);
        const ar = Math.hypot(d.anchorX, d.anchorY);
        if (ge(ar, rule.distance)) d.moved = Math.max(d.moved, ar - Math.hypot(x, y));
      }
      d.lastX = x; d.lastY = y; break;
    case 'knead': {
      if (!within(x, y)) break;
      const r = Math.hypot(x - d.anchorX, y - d.anchorY);
      if (r > d.peakDist) d.peakDist = r;
      if (d.phase === 0) {
        d.moved = d.peakDist;
        if (ge(d.peakDist, rule.push)) { d.total = Math.min(rule.rounds * 2, d.total + 1); d.phase = 1; d.moved = 0; }
      } else {
        d.moved = Math.max(d.moved, d.peakDist - r);
        if (ge(d.moved, rule.pull)) { d.total = Math.min(rule.rounds * 2, d.total + 1); d.phase = 0; d.anchorX = x; d.anchorY = y; d.peakDist = 0; d.moved = 0; }
      }
      d.lastX = x; d.lastY = y; break;
    }
    case 'rotate':
      if (!within(x, y)) { d.lastX = x; d.lastY = y; break; }
      if (ge(Math.hypot(x, y), 16)) {
        const a = Math.atan2(y, x);
        if (Number.isFinite(d.prevAngle)) {
          const deg = angleDelta(d.prevAngle, a);
          if (le(Math.abs(deg), 90)) d.total += deg;
        }
        d.prevAngle = a;
      }
      d.moved = y - d.anchorY; d.lastX = x; d.lastY = y; break;
    case 'peel':
      if (!within(x, y)) break;
      if (d.anchorY <= 60 && !d.aux && ge(y - d.anchorY, rule.distance)) { d.count = Math.min(rule.strips, d.count + 1); d.aux = 1; }
      d.lastX = x; d.lastY = y; break;
    case 'spread':
      if (!within(x, y)) break;
      markCells(d, d.lastX, d.lastY, x, y); d.lastX = x; d.lastY = y; break;
    case 'flip':
      if (!within(x, y)) break;
      if (y >= 0) d.phase = 1;
      if (d.phase === 1) { if (y > d.peakY) d.peakY = y; d.moved = Math.max(d.moved, d.peakY - y); }
      d.lastX = x; d.lastY = y; break;
    case 'cut':
      if (!within(x, y)) break;
      d.minX = Math.min(d.minX, x); d.maxX = Math.max(d.maxX, x);
      if (d.aux === 0 && d.anchorY <= 50) {
        const dx = x - d.anchorX, dy = y - d.anchorY;
        let ok = ge(dy, rule.distance) && le(Math.max(d.maxX - d.anchorX, d.anchorX - d.minX), 56);
        if (!ok && /diagonal-45deg/.test(step.variant ?? '')) {
          const p1 = (dx + dy) / Math.SQRT2, q1 = (dy - dx) / Math.SQRT2, p2 = (dx - dy) / Math.SQRT2, q2 = (dx + dy) / Math.SQRT2;
          ok = (ge(p1, rule.distance) && le(Math.abs(q1), 56)) || (ge(p2, rule.distance) && le(Math.abs(q2), 56));
        }
        if (ok) { d.count = Math.min(rule.maxCuts, d.count + 1); d.aux = 1; }
      }
      d.lastX = x; d.lastY = y; break;
    case 'take': case 'place': case 'scoop':
      if (!within(x, y)) break;
      d.moved = Math.max(d.moved, Math.hypot(x - d.anchorX, y - d.anchorY));
      if (!d.aux && segmentDistance(0, 0, d.lastX, d.lastY, x, y) <= 70) d.aux = 1;
      d.lastX = x; d.lastY = y; break;
    case 'crack':
      if (!within(x, y)) break;
      if (d.stage === 1) d.moved = Math.max(d.moved, Math.hypot(x, y) - Math.hypot(d.anchorX, d.anchorY));
      else if (d.stage === 2) d.moved = Math.max(d.moved, Math.hypot(x - d.anchorX, y - d.anchorY));
      d.lastX = x; d.lastY = y; break;
  }
}

function finish(step: KitchenStep, rule: Rule, d: WorkbenchData, x: number, y: number, rb: WorkbenchData): WorkbenchState {
  const inb = within(x, y);
  const restore = () => build(step, rule, copy(rb), false, undefined, rb.lastX, rb.lastY, false);
  const commit = (nd: WorkbenchData, done: boolean) => build(step, rule, nd, false, undefined, x, y, done);
  switch (step.action) {
    case 'take':
      if (!rule.pullTake) return inb && ge(Math.hypot(x - d.anchorX, y - d.anchorY), rule.distance) ? commit(d, true) : restore();
      if (!(inb && ge(Math.hypot(x - d.anchorX, y - d.anchorY), rule.distance))) return restore();
      { const nd = copy(d); nd.count = Math.min(rule.pulls, nd.count + 1); nd.moved = 0; nd.aux = 0; return commit(nd, nd.count >= rule.pulls); }
    case 'place': return inb && ge(Math.hypot(x - d.anchorX, y - d.anchorY), rule.distance) ? commit(d, true) : restore();
    case 'scoop': return inb && ge(Math.hypot(x - d.anchorX, y - d.anchorY), rule.distance) && (d.aux & 1) === 1 ? commit(d, true) : restore();
    case 'wash': { const nd = copy(d); nd.water = 0; return commit(nd, ready(step, rule, nd)); }
    case 'cut': { const nd = copy(d); nd.aux = 0; nd.moved = 0; return commit(nd, nd.count >= rule.maxCuts); }
    case 'crack':
      if (d.stage === 0) {
        if (!(inb && Math.hypot(x - d.anchorX, y - d.anchorY) < 20)) return restore();
        const nd = copy(d); nd.count = Math.min(2, nd.count + 1); if (nd.count >= 2) nd.stage = 1; nd.moved = 0; return commit(nd, false);
      }
      if (d.stage === 1) {
        if (!(inb && ge(Math.hypot(x, y) - Math.hypot(d.anchorX, d.anchorY), rule.distance))) return restore();
        const nd = copy(d); nd.stage = 2; nd.moved = 0; return commit(nd, false);
      }
      return d.stage === 2 && inb && ge(Math.hypot(x - d.anchorX, y - d.anchorY), 50) ? commit(d, true) : restore();
    case 'stir': { const nd = copy(d); nd.prevAngle = NaN; return commit(nd, ge(nd.total, rule.angle)); }
    case 'pour': { const nd = copy(d); nd.rate = 0; return commit(nd, ge(nd.total, rule.finish)); }
    case 'peel': { const nd = copy(d); nd.aux = 0; return commit(nd, nd.count >= rule.strips); }
    case 'spread': return commit(d, pop(d.mask & 0x1ff) >= 6);
    case 'rotate': return inb && ready(step, rule, d) ? commit(d, true) : restore();
    case 'squeeze': return inb && ready(step, rule, d) ? commit(d, true) : restore();
    case 'knead': {
      if (!inb) return restore();
      const nd = copy(d);
      if (nd.total >= rule.rounds * 2) return commit(nd, true);
      if (nd.total % 2 === 1) nd.total -= 1;
      nd.phase = 0; nd.moved = 0; nd.peakDist = 0;
      return commit(nd, false);
    }
    case 'flip': return inb && ready(step, rule, d) ? commit(d, true) : restore();
    case 'heat': return commit(d, rule.timed ? ge(d.total, rule.duration) : d.count >= rule.strokes);
    case 'blend': return commit(d, ge(d.total, rule.duration));
    default: return restore();
  }
}

function release(state: WorkbenchState, rule: Rule, x: number, y: number, at: number): WorkbenchState {
  const rb = state.rollback ?? state.data, d = copy(state.data);
  applySample(state.step, rule, d, x, y, at, true);
  return finish(state.step, rule, d, x, y, rb);
}

function tapState(state: WorkbenchState, rule: Rule, x: number, y: number): WorkbenchState {
  const step = state.step, rb = state.active && state.rollback ? state.rollback : undefined;
  const d = copy(rb ?? state.data);
  const mk = (data: WorkbenchData, done = false) => build(step, rule, data, false, undefined, x, y, done);
  const cancel = () => rb ? build(step, rule, copy(rb), false, undefined, rb.lastX, rb.lastY, false) : state;
  switch (step.action) {
    case 'rotate': return mk(d, true);
    case 'wash': d.water = d.water ? 0 : 1; return mk(d);
    case 'cut': return d.count >= rule.baseCuts ? mk(d, true) : cancel();
    case 'stir': return ge(d.total, rule.angle) ? mk(d, true) : cancel();
    case 'crack':
      if (d.stage === 2) { d.stage = 3; return mk(d, true); }
      if (d.stage !== 0) return cancel();
      if (!within(x, y)) return cancel();
      d.count = Math.min(2, d.count + 1); if (d.count >= 2) d.stage = 1;
      return mk(d);
    default: return state;
  }
}

function assist(state: WorkbenchState, rule: Rule): WorkbenchState {
  const step = state.step, d = copy(state.data);
  d.assists = Math.min(rule.assists, d.assists + 1);
  const n = d.assists;
  switch (step.action) {
    case 'take':
      if (rule.pullTake) d.count = Math.min(rule.pulls, d.count + 1); else d.stage = Math.min(2, Math.max(d.stage, n));
      break;
    case 'wash':
      d.water = n >= rule.assists ? 0 : 1;
      if (n >= 2) d.mask |= 1 << (n - 2);
      d.count = pop(d.mask & 7);
      d.total = Math.max(d.total, Math.min(rule.duration, 300 * (n - 1)));
      d.moved = Math.max(d.moved, Math.min(rule.distance, 20 * (n - 1)));
      break;
    case 'cut': d.count = Math.min(rule.maxCuts, Math.max(d.count, n)); break;
    case 'crack':
      d.count = Math.max(d.count, Math.min(2, n));
      d.stage = Math.max(d.stage, n <= 1 ? 0 : n === 2 ? 1 : n === 3 ? 2 : 3);
      break;
    case 'stir': d.total = Math.max(d.total, Math.min(rule.maxAngle, n * 90)); if (!d.dir) d.dir = 1; break;
    case 'pour': d.total = Math.max(d.total, clamp((n - 2) * 0.25, 0, 1)); break;
    case 'peel': d.count = Math.max(d.count, Math.min(rule.strips, n)); break;
    case 'spread':
      d.mask |= (1 << Math.min(6, n)) - 1;
      d.count = Math.min(6, pop(d.mask & 0x1ff));
      break;
    case 'squeeze': d.total = Math.max(d.total, n >= 2 ? rule.duration : rule.duration / 2); d.moved = 0; break;
    case 'knead': d.total = Math.max(d.total, Math.min(rule.rounds * 2, n)); d.phase = d.total % 2; d.moved = 0; d.peakDist = 0; break;
    case 'flip': d.phase = 1; d.moved = Math.max(d.moved, n >= 2 ? rule.distance : rule.distance / 2); break;
    case 'heat':
      if (rule.timed) d.total = Math.max(d.total, Math.min(rule.duration, n * rule.duration / 2));
      else d.count = Math.max(d.count, Math.min(rule.strokes, n));
      break;
    case 'blend': d.total = Math.max(d.total, Math.min(rule.duration, n * rule.duration / 2)); break;
    case 'scoop': case 'place': d.stage = Math.min(2, Math.max(d.stage, n)); break;
  }
  const done = n >= rule.assists;
  if (done && step.action === 'take' && !rule.pullTake) d.stage = 2;
  if (done && (step.action === 'scoop' || step.action === 'place')) d.stage = 2;
  if (done && step.action === 'flip') { d.phase = 1; d.moved = rule.distance; }
  return build(step, rule, d, false, undefined, state.x, state.y, done);
}

export function createWorkbench(step: KitchenStep): WorkbenchState {
  const d: WorkbenchData = {
    assists: 0, count: 0, total: 0, moved: 0, mask: 0, stage: 0, phase: 0, dir: 0, sign: 0, aux: 0,
    anchorX: 0, anchorY: 0, lastX: 0, lastY: 0, lastAt: 0, prevAngle: NaN, peakDist: 0, peakY: 0,
    minX: 0, maxX: 0, rate: 0, water: 0,
  };
  return build(step, parse(step), d, false, undefined, 0, 0, false);
}

export function advanceWorkbench(state: WorkbenchState, input: WorkbenchInput): WorkbenchState {
  if (state.done) return state;
  const sample = contactInput(state.active, state, state.data.lastAt, input);
  if (!sample) return state;
  const { type, at, x, y } = sample;
  const step = state.step, rule = parse(step);
  if (type === 'assist') return assist(state, rule);
  if (type === 'cancel') {
    if (!state.rollback) return state;
    const rb = state.rollback;
    return build(step, rule, copy(rb), false, undefined, rb.lastX, rb.lastY, false);
  }
  if (type === 'down') {
    if (!within(x, y)) return state;
    const snap = copy(state.data), d = copy(snap);
    d.lastX = x; d.lastY = y; d.lastAt = at; d.anchorX = x; d.anchorY = y;
    d.phase = 0; d.sign = 0; d.aux = 0; d.peakDist = 0; d.peakY = y; d.minX = x; d.maxX = x; d.prevAngle = NaN; d.rate = 0;
    if (step.action !== 'wash') d.moved = 0;
    switch (step.action) {
      case 'stir': { const r = Math.hypot(x, y); d.prevAngle = r >= 36 - EPS && r <= 152 + EPS ? Math.atan2(y, x) : NaN; break; }
      case 'rotate': d.total = 0; d.prevAngle = Math.hypot(x, y) >= 16 - EPS ? Math.atan2(y, x) : NaN; break;
      case 'squeeze': d.total = 0; break;
      case 'spread': markCells(d, x, y, x, y); break;
      case 'flip': d.phase = y >= 0 ? 1 : 0; break;
      case 'scoop': if (Math.hypot(x, y) <= 70) d.aux = 1; break;
    }
    return build(step, rule, d, true, snap, x, y, false);
  }
  if (type === 'move' || type === 'hold') {
    if (!state.rollback) return state;
    const d = copy(state.data);
    applySample(step, rule, d, x, y, at, false);
    return build(step, rule, d, true, state.rollback, x, y, false);
  }
  if (type === 'up') return state.rollback ? release(state, rule, x, y, at) : state;
  if (type === 'tap') {
    if (!state.active) return tapState(state, rule, x, y);
    const a = state.action;
    if (a === 'cut' || a === 'stir') {
      const out = release(state, rule, x, y, at);
      if (out.done) return out;
      const ok = a === 'cut' ? out.data.count >= rule.baseCuts : ge(out.data.total, rule.angle);
      return ok ? build(step, rule, copy(out.data), false, undefined, x, y, true) : out;
    }
    if (a === 'wash') {
      const st = state.data, rb = state.rollback ?? st;
      const flowed = st.moved !== rb.moved || st.total !== rb.total || st.mask !== rb.mask;
      return flowed ? release(state, rule, x, y, at) : tapState(state, rule, x, y);
    }
    if (a === 'rotate') return state.data.total !== 0 || state.data.moved !== 0 ? release(state, rule, x, y, at) : tapState(state, rule, x, y);
    if (a === 'crack') {
      const st = state.data;
      const movedAway = Math.hypot(x - st.anchorX, y - st.anchorY) >= 20;
      return st.stage === 1 || (st.stage === 2 && st.moved !== 0) || (st.stage === 0 && movedAway)
        ? release(state, rule, x, y, at) : tapState(state, rule, x, y);
    }
    return release(state, rule, x, y, at);
  }
  return state;
}
