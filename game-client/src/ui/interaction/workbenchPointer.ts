import { svgPoint } from '../dom';
import { ORIENTATION_PAUSE_EVENT } from '../platform/orientationGuard';
import type { SceneScope } from '../scope';
import { arbitratePointerGesture } from '../scene/interaction/gestureArbiter';

export type WorkbenchPoint = Readonly<{ x: number; y: number }>;
export type WorkbenchPointerPhase = 'down' | 'move' | 'hold' | 'up' | 'tap' | 'cancel';
export interface WorkbenchPointerSample {
  readonly phase: WorkbenchPointerPhase;
  readonly point: WorkbenchPoint;
  readonly origin: WorkbenchPoint;
  readonly at: number;
  readonly source: string;
  readonly dragging: boolean;
}

export interface WorkbenchTarget extends WorkbenchPoint {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly layer?: number;
}

/** Target extents are centered in workbench units. Callers offer only legal destinations. */
export function nearestWorkbenchTarget(point: WorkbenchPoint, targets: readonly WorkbenchTarget[]): string | undefined {
  let best: WorkbenchTarget | undefined;
  let distance = Infinity;
  for (const target of targets) {
    const x = Math.abs(point.x - target.x), y = Math.abs(point.y - target.y);
    const d = Math.hypot(x, y);
    if (Math.hypot(Math.max(0, x - target.width / 2), Math.max(0, y - target.height / 2)) > 12 && d > 32) continue;
    if (d < distance || d === distance && (target.layer ?? 0) > (best?.layer ?? 0)) {
      distance = d;
      best = target;
    }
  }
  return best?.id;
}

export interface WorkbenchPointerOptions {
  readonly inputRoot?: HTMLElement;
  readonly resolveSource?: (target: Element | null, point: WorkbenchPoint) => string | undefined;
  readonly clock: () => number;
  readonly enabled: () => boolean;
  readonly onSample: (sample: WorkbenchPointerSample) => void;
  readonly onLongPress?: (source: string) => void;
  readonly allowLongPress?: (source: string) => boolean;
}

interface CapturedPointer {
  readonly id: number;
  readonly pointerType: string;
  readonly source: string;
  readonly pointAt: (x: number, y: number) => WorkbenchPoint;
  readonly origin: WorkbenchPoint;
  readonly started: number;
  point: WorkbenchPoint;
  dragging: boolean;
  named: boolean;
}

/**
 * One captured pointer for a logical SVG workbench. Coordinates and time share its
 * transform and visible clock from the first point until release or cancellation.
 */
export function bindWorkbenchPointer(svg: SVGSVGElement, scope: SceneScope, opts: WorkbenchPointerOptions) {
  const inputRoot = opts.inputRoot ?? svg;
  let active: CapturedPointer | undefined;
  let ownsTap = false;

  const report = (pointer: CapturedPointer, phase: WorkbenchPointerPhase) => opts.onSample({
    phase,
    point: pointer.point,
    origin: pointer.origin,
    at: opts.clock(),
    source: pointer.source,
    dragging: pointer.dragging,
  });

  const update = (p: CapturedPointer, ev: PointerEvent) => {
    p.point = p.pointAt(ev.clientX, ev.clientY);
    if (!p.dragging) {
      const claim = arbitratePointerGesture({
        insideMenu: false, hitDraggableItem: true, hitPlayerActor: false, allowCameraPan: false,
        rotationDeg: 0, dxClient: p.point.x - p.origin.x, dyClient: p.point.y - p.origin.y, itemDeadzonePx: 8,
      });
      p.dragging = claim.claim === 'item_drag';
    }
  };

  const release = (p: CapturedPointer) => {
    active = undefined;
    if (inputRoot.hasPointerCapture(p.id)) inputRoot.releasePointerCapture(p.id);
  };

  const cancel = () => {
    const p = active;
    if (!p) return;
    release(p);
    report(p, 'cancel');
  };

  const down = (event: Event) => {
    const ev = event as PointerEvent;
    if (active || ev.button !== 0 || !opts.enabled()) return;
    const inverse = svg.getScreenCTM()?.inverse();
    const pointAt = (x: number, y: number): WorkbenchPoint => {
      if (!inverse) return svgPoint(svg, x, y);
      return { x: inverse.a * x + inverse.c * y + inverse.e, y: inverse.b * x + inverse.d * y + inverse.f };
    };
    const origin = pointAt(ev.clientX, ev.clientY);
    const target = ev.target as Element | null;
    const source = opts.resolveSource ? opts.resolveSource(target, origin)
      : target?.closest('[data-k66-input]')?.getAttribute('data-k66-input');
    if (!source) return;
    ev.preventDefault();
    ev.stopPropagation();
    try {
      inputRoot.setPointerCapture(ev.pointerId);
    } catch {
      return;
    }
    ownsTap = true;
    active = {
      id: ev.pointerId, pointerType: ev.pointerType, origin, point: origin, source,
      started: opts.clock(), dragging: false, named: false, pointAt,
    };
    report(active, 'down');
  };

  const nameOnHold = (p: CapturedPointer) => {
    if (p.dragging || p.named || !opts.onLongPress || opts.allowLongPress?.(p.source) === false
      || opts.clock() - p.started < 450) return;
    p.named = true;
    opts.onLongPress(p.source);
  };

  const move = (event: Event) => {
    const ev = event as PointerEvent;
    const p = active;
    if (!p || ev.pointerId !== p.id) return;
    if (!opts.enabled()) { cancel(); return; }
    ev.preventDefault();
    ev.stopPropagation();
    update(p, ev);
    if (p.dragging && !p.named) report(p, 'move');
  };

  const up = (event: Event) => {
    const ev = event as PointerEvent;
    const p = active;
    if (!p || ev.pointerId !== p.id) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (!opts.enabled()) { cancel(); return; }
    update(p, ev);
    nameOnHold(p);
    release(p);
    if (p.named) report(p, 'cancel');
    else report(p, p.dragging ? 'up' : 'tap');
  };

  const abort = (event: Event) => {
    if ((event as PointerEvent).pointerId === active?.id) cancel();
  };

  if (opts.inputRoot) {
    // A captured tap can synchronously remove the overlay during pointerup.
    // Cancel the browser's follow-up click at the source while the root still exists.
    scope.listen(opts.inputRoot, 'touchstart', event => {
      if (active?.pointerType === 'touch' && event.touches.length === 1 && event.cancelable) event.preventDefault();
    }, { passive: false });
    // Remounting a shelf or changing steps can put a new button beneath a released finger.
    // The captured tap owns activation. Keep keyboard, assistive and programmatic clicks.
    scope.listen(opts.inputRoot, 'pointerdown', () => { if (!active) ownsTap = false; }, true);
    scope.listen(opts.inputRoot, 'click', event => {
      if (active || (ownsTap && event.isTrusted && event.detail !== 0)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, true);
  }
  scope.listen(inputRoot, 'pointerdown', down, { passive: false });
  scope.listen(inputRoot, 'pointermove', move, { passive: false });
  scope.listen(inputRoot, 'pointerup', up, { passive: false });
  scope.listen(inputRoot, 'pointercancel', abort);
  scope.listen(inputRoot, 'lostpointercapture', abort);
  scope.listen(window, 'blur', cancel);
  scope.listen(window, 'resize', cancel);
  scope.listen(window, ORIENTATION_PAUSE_EVENT, cancel);
  scope.listen(document, 'visibilitychange', () => { if (document.hidden) cancel(); });
  scope.own(cancel);

  return {
    get active(): boolean { return Boolean(active); },
    cancel,
    tick(): void {
      const p = active;
      if (!p) return;
      if (!opts.enabled()) { cancel(); return; }
      nameOnHold(p);
      if (!p.named) report(p, 'hold');
    },
  };
}

