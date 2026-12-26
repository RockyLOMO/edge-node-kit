import type { SceneScope } from '../../scope';

const CLICK_ECHO_MS = 700;
const CLICK_ECHO_DISTANCE = 4;

interface VerifiedTap {
  target: Element;
  resolve: (hit: Element) => Element | null | undefined;
  activate?: () => void;
  onMiss?: () => void;
}

interface ReleaseControls {
  /** Other pointers still participate in multi-touch cancellation, but keep their native clicks. */
  accepts?: (event: PointerEvent) => boolean;
  onPress: (event: PointerEvent) => void;
  /** Return nothing for native handling, 'suppress' for a consumed gesture, or a tap to verify. */
  onRelease: (event: PointerEvent) => VerifiedTap | 'suppress' | void;
  onCancel: () => void;
}

export const isDirectPointer = (event: PointerEvent): boolean =>
  event.pointerType === 'touch' || event.pointerType === 'pen';

/**
 * Some browsers omit click on the first tap after a swipe. Verify the original control under the
 * release point, then activate it once. A native click may follow, including on a newly opened panel.
 */
export function bindPointerReleases(scope: SceneScope, controls: ReleaseControls) {
  const presses = new Map<number, { owned: boolean; cancelled: boolean }>();
  const echoes = new Map<number, { x: number; y: number; expires: number; pressSequence: number }>();
  let pressSequence = 0;
  const pruneEchoes = (now: number) => {
    for (const [id, echo] of echoes) if (echo.expires < now) echoes.delete(id);
  };
  const suppressEcho = (event: PointerEvent) => {
    const now = performance.now();
    pruneEchoes(now);
    echoes.set(event.pointerId, { x: event.clientX, y: event.clientY, expires: now + CLICK_ECHO_MS, pressSequence });
  };

  scope.listen(window, 'pointerdown', event => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    pressSequence += 1;
    echoes.delete(event.pointerId);
    const owned = controls.accepts?.(event) ?? true;
    const multi = presses.size > 0;
    presses.set(event.pointerId, { owned, cancelled: multi });
    if (multi) {
      for (const press of presses.values()) press.cancelled = true;
      controls.onCancel();
    } else if (owned) controls.onPress(event);
  }, true);

  scope.listen(window, 'pointerup', event => {
    const press = presses.get(event.pointerId);
    presses.delete(event.pointerId);
    if (!press?.owned) return;
    const tap = press.cancelled ? 'suppress' : controls.onRelease(event);
    if (!tap) return;
    suppressEcho(event);
    if (tap === 'suppress') return;
    const hit = document.elementFromPoint(event.clientX, event.clientY);
    if (!tap.target.isConnected || !hit || tap.resolve(hit) !== tap.target) {
      tap.onMiss?.();
      return;
    }
    if (tap.activate) return tap.activate();
    tap.target.dispatchEvent(new PointerEvent('click', {
      bubbles: true, cancelable: true, detail: 1,
      pointerId: event.pointerId, pointerType: event.pointerType,
      clientX: event.clientX, clientY: event.clientY,
    }));
  }, true);

  scope.listen(window, 'pointercancel', event => {
    const press = presses.get(event.pointerId);
    presses.delete(event.pointerId);
    if (!press?.owned) return;
    if (!press.cancelled) controls.onCancel();
    suppressEcho(event);
  }, true);

  scope.listen(window, 'click', event => {
    if (!event.isTrusted || event.detail === 0 || echoes.size === 0) return;
    pruneEchoes(performance.now());
    const pointerId = (event as PointerEvent).pointerId;
    const echoId = pointerId > 0 ? pointerId : Array.from(echoes).find(([, echo]) => (
      echo.pressSequence === pressSequence && Math.hypot(event.clientX - echo.x, event.clientY - echo.y) <= CLICK_ECHO_DISTANCE
    ))?.[0];
    if (echoId === undefined || !echoes.delete(echoId)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  const clear = () => {
    presses.clear();
    echoes.clear();
  };
  const interrupt = () => {
    controls.onCancel(); // Also clear gestures waiting for a second tap between presses.
    clear();
  };
  scope.listen(window, 'visibilitychange', () => { if (document.hidden) interrupt(); }, true);
  scope.listen(window, 'blur', interrupt);
  scope.own(() => {
    if (presses.size) controls.onCancel();
    clear();
  });
  return {
    cancelPress(pointerId: number) {
      const press = presses.get(pointerId);
      if (press) press.cancelled = true;
    },
  };
}
