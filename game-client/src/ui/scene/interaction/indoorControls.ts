import type { Vec2 } from '../../../core/home/roomNav';
import type { GroundTap } from '../../../core/scene/movement/movementIntent';
import type { SceneScope } from '../../scope';
import { logicalTapPoint, pointerKind } from './groundTap';
import { bindPointerReleases, isDirectPointer } from './pointerRelease';
import { arbitratePointerGesture, DEFAULT_ITEM_DRAG_DEADZONE, ITEM_HOLD_MS, ITEM_HOLD_SLOP, type GestureClaimKind } from './gestureArbiter';
import type { SceneRuntime } from '../sceneRuntime';

/** object keeps the home direct-drag contract. Fixed targets pan, hold targets require a deliberate pickup. */
export type IndoorHit = 'ground' | 'player' | 'object' | 'fixed' | 'hold' | 'backdrop';
type LogicalViewport = { rotationDeg: 0 | 90; viewportW: number };

/** Normalize once before the shared double-tap recognizer checks position and pointer kind. */
export function indoorGroundTap(
  event: MouseEvent,
  map: string,
  viewport: LogicalViewport | null | undefined,
  at = performance.now(),
): GroundTap {
  return { ...logicalTapPoint(event, viewport), at, map, pointer: pointerKind(event) };
}

/** A pointer's starting target owns its gesture even if the pointer leaves that target. */
export class IndoorPointer {
  readonly pointerId: number;
  private readonly start: Vec2;
  private previous: Vec2 = { x: 0, y: 0 };
  private readonly downAt: number;
  private holdEligible = true;
  private pickedUp = false;
  claim: GestureClaimKind = 'tap';

  constructor(
    event: PointerEvent,
    readonly hit: IndoorHit,
    private readonly rotation: 0 | 90,
    private readonly allowYPan: boolean,
  ) {
    this.pointerId = event.pointerId;
    this.start = { x: event.clientX, y: event.clientY };
    this.downAt = event.timeStamp;
  }

  /** Called by the visible scene clock. A move at the exact threshold gets first refusal. */
  lift(now: number): boolean {
    if (this.hit !== 'hold' || this.claim !== 'tap' || this.pickedUp || !this.holdEligible ||
        !(now - this.downAt >= ITEM_HOLD_MS)) return false;
    this.pickedUp = true;
    return true;
  }

  move(event: PointerEvent): { started: boolean; delta: Vec2; lifted: boolean } {
    if (event.pointerId !== this.pointerId) return { started: false, delta: { x: 0, y: 0 }, lifted: false };
    const lateLift = event.timeStamp - this.downAt > ITEM_HOLD_MS && this.lift(event.timeStamp);
    const gesture = arbitratePointerGesture({
      insideMenu: this.hit === 'backdrop',
      hitDraggableItem: this.hit === 'object' || this.pickedUp,
      hitPlayerActor: this.hit === 'player',
      allowCameraPan: this.hit === 'ground' || this.hit === 'fixed' || (this.hit === 'hold' && !this.pickedUp),
      allowYPan: this.allowYPan,
      dxClient: event.clientX - this.start.x,
      dyClient: event.clientY - this.start.y,
      rotationDeg: this.rotation,
    });
    if (gesture.distance > ITEM_HOLD_SLOP) this.holdEligible = false;
    const claim = gesture.claim === 'menu' && gesture.distance < DEFAULT_ITEM_DRAG_DEADZONE ? 'tap' : gesture.claim;
    const started = this.claim === 'tap' && claim !== 'tap';
    if (started) this.claim = claim;
    const delta = started ? { x: gesture.logicalDx, y: gesture.logicalDy }
      : { x: gesture.logicalDx - this.previous.x, y: gesture.logicalDy - this.previous.y };
    this.previous = { x: gesture.logicalDx, y: gesture.logicalDy };
    return { started, delta, lifted: lateLift || this.lift(event.timeStamp) };
  }
}

interface IndoorControlsOptions {
  scope: SceneScope;
  stage: () => SVGSVGElement | null;
  rotation: () => 0 | 90;
  allowYPan?: boolean;
  stageHit: (target: Element) => IndoorHit;
  stageTapTarget: (target: Element, stage: SVGSVGElement) => Element | null;
  navigationTarget?: (target: Element) => HTMLButtonElement | null;
  onStagePress?: (target: Element, hit: IndoorHit) => void;
  onStageDrag?: (event: PointerEvent, stage: SVGSVGElement, claim: IndoorPointer['claim'], started: boolean, delta: Vec2) => void;
  runtime?: Pick<SceneRuntime, 'onInput' | 'diagnostics' | 'boundedLogicalPan'>;
  minCameraY?: number;
  onItemLift?: (origin: Element, event: PointerEvent) => boolean;
  onItemDrop?: (event: PointerEvent, stage: SVGSVGElement) => void;
  onStageRelease?: () => void;
  onCancel?: () => void;
}

type ActivePointer = { pointer: IndoorPointer } & (
  | { kind: 'stage'; stage: SVGSVGElement; origin: Element; down: PointerEvent; target: Element | null; captured: boolean }
  | { kind: 'navigation'; target: HTMLButtonElement }
);

/** Share pointer ownership, drag capture, and release-based activation across indoor stages. */
export function bindIndoorControls(options: IndoorControlsOptions): { cancel: () => void } {
  const { scope } = options;
  let active: ActivePointer | null = null;
  let pending: { event: PointerEvent; started: boolean; delta: Vec2 } | undefined;

  const releaseCapture = (input: ActivePointer) => {
    const id = input.pointer.pointerId;
    if (input.kind === 'stage' && input.captured && input.stage.hasPointerCapture(id)) input.stage.releasePointerCapture(id);
  };
  const cancel = () => {
    const input = active;
    active = null;
    if (pending) options.runtime?.diagnostics.discardPointerSamples();
    pending = undefined;
    if (input) {
      releases.cancelPress(input.pointer.pointerId);
      releaseCapture(input);
    }
    options.onCancel?.();
  };
  const stageContains = (stage: SVGSVGElement, target: unknown): target is Element =>
    target instanceof Element && stage.contains(target);

  const onPress = (event: PointerEvent) => {
    const stage = options.stage();
    const touch = isDirectPointer(event);
    if (stage && stageContains(stage, event.target)) {
      const hit = options.stageHit(event.target);
      const pointer = new IndoorPointer(event, hit, options.rotation(), options.allowYPan ?? false);
      const target = options.stageTapTarget(event.target, stage);
      active = { kind: 'stage', stage, pointer, captured: false, origin: target ?? event.target, down: event, target: touch ? target : null };
      options.onStagePress?.(event.target, hit);
      return;
    }

    cancel();
    const button = touch && event.target instanceof Element ? options.navigationTarget?.(event.target) : null;
    if (button) {
      const pointer = new IndoorPointer(event, 'object', options.rotation(), false);
      active = { kind: 'navigation', pointer, target: button };
    }
  };

  type StageInput = Extract<ActivePointer, { kind: 'stage' }>;
  const current = (input: StageInput) => options.stage() === input.stage && input.origin.isConnected &&
    (input.pointer.claim === 'camera_pan' || !input.origin.closest?.('[data-offscreen="true"],[aria-hidden="true"]'));
  const pickup = (input: StageInput) => {
    if (options.onItemLift?.(input.origin, input.down) !== true) cancel();
  };
  const drain = (input: StageInput) => {
    if (!pending) return;
    const sample = pending;
    pending = undefined;
    options.onStageDrag?.(sample.event, input.stage, input.pointer.claim, sample.started, sample.delta);
  };
  const sample = (input: ActivePointer, event: PointerEvent, releasing: boolean) => {
    if (input.kind === 'stage' && !current(input)) return cancel();
    const { started, delta, lifted } = input.pointer.move(event);
    if (input.kind !== 'stage') return;
    if (lifted) pickup(input);
    if (input !== active || input.pointer.claim === 'tap' || input.pointer.claim === 'menu') return;
    if (started && !releasing) {
      try {
        input.stage.setPointerCapture(event.pointerId);
        input.captured = true;
      } catch { return cancel(); }
    }
    if (delta.x !== 0 || delta.y !== 0) {
      options.runtime?.diagnostics.recordPointer(event.timeStamp, input.pointer.claim, input.pointer.hit);
      // Absolute drags use the last point. Pan accumulates clamped relative movement in constant space.
      const prior = input.pointer.claim === 'camera_pan' && pending
        ? options.runtime?.boundedLogicalPan(pending.delta.x, pending.delta.y, options.minCameraY) : undefined;
      pending = { event, started: started || !!pending?.started, delta: prior ? { x: prior.x + delta.x, y: prior.y + delta.y } : delta };
    }
    if (!options.runtime || releasing) drain(input);
  };
  if (options.runtime) scope.own(options.runtime.onInput(now => {
    const input = active;
    if (input?.kind !== 'stage') return;
    if (!current(input)) return cancel();
    if (input.pointer.lift(now)) pickup(input);
    if (active === input && pending) drain(input);
  }));

  scope.listen(window, 'pointermove', (event) => {
    const input = active;
    if (!input || input.pointer.pointerId !== event.pointerId) return;
    for (const point of event.getCoalescedEvents?.() ?? []) {
      if (active === input && point.pointerId === event.pointerId) sample(input, point, false);
    }
    if (active === input) sample(input, event, false);
  }, true);

  scope.listen(window, 'lostpointercapture', (event) => {
    // Losing implicit capture on a child when the stage takes over is expected.
    if (active?.kind === 'stage' && active.captured && active.stage === event.target && active.pointer.pointerId === event.pointerId) cancel();
  }, true);

  const releases = bindPointerReleases(scope, {
    onPress,
    onCancel: cancel,
    onRelease(event) {
      const input = active;
      if (!input || input.pointer.pointerId !== event.pointerId) return;
      sample(input, event, true);
      if (input !== active) return 'suppress';
      active = null;
      releaseCapture(input);
      if (input.kind === 'stage') {
        if (input.pointer.claim === 'item_drag') options.onItemDrop?.(event, input.stage);
        options.onStageRelease?.();
      }
      if (input.pointer.claim !== 'tap' || (input.kind === 'stage' && !stageContains(input.stage, event.target))) {
        return 'suppress';
      }
      if (!input.target) return;
      if (input.kind === 'navigation') {
        return { target: input.target, resolve: hit => options.navigationTarget?.(hit), activate: () => input.target.click() };
      }
      return {
        target: input.target,
        resolve: hit => options.stage() === input.stage && stageContains(input.stage, hit)
          ? options.stageTapTarget(hit, input.stage) : null,
        onMiss: options.onCancel,
      };
    },
  });
  return { cancel };
}
