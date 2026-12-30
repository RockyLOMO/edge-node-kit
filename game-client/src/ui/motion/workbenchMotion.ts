import { motionOn } from '../feedback';
import type { SceneScope } from '../scope';

type Gsap = typeof import('gsap').gsap;
type Timeline = ReturnType<Gsap['timeline']>;
type Vars = Parameters<Gsap['set']>[1];
type Context = ReturnType<Gsap['context']>;
type TimelineDefinition = { readonly duration: number; readonly from: Vars; readonly to?: Vars };
type ActiveTween = { timeline: Timeline; context: Context; start: number; duration: number; onFinish?: () => void };

const definitions = {
  cut: { duration: .14, from: { scale: .95 }, to: { scale: 1 } },
  flip: { duration: .38, from: { scaleY: .7 }, to: { scaleY: 1 } },
  pour: { duration: .28, from: { scale: .85, opacity: .58 }, to: { scale: 1, opacity: 1 } },
  serve: { duration: .45, from: { scale: .94, opacity: .7 }, to: { scale: 1, opacity: 1 } },
  grip: { duration: .15, from: { opacity: .78 }, to: { opacity: 1 } },
  openStorage: { duration: .34, from: { scaleX: .04, transformOrigin: '-20px 50%' }, to: { scaleX: 1 } },
  closeStorage: { duration: .24, from: { scaleX: 1, transformOrigin: '-20px 50%' }, to: { scaleX: .04 } },
  turnPage: { duration: .24, from: { scaleX: .86, opacity: .55 }, to: { scaleX: 1, opacity: 1 } },
  returnFood: { duration: .18, from: {}, to: { x: 0, y: 0 } },
  transition: { duration: .28, from: { opacity: .38 }, to: { opacity: 1 } },
} satisfies Record<string, TimelineDefinition>;
type Effect = keyof typeof definitions;
let modulePromise: Promise<Gsap | null> | undefined;

export function preloadWorkbenchMotion(): Promise<Gsap | null> {
  return modulePromise ??= import('gsap').then(({ gsap }) => gsap, () => {
    modulePromise = undefined;
    return null;
  });
}

export function createWorkbenchMotion(root: Element, scope: SceneScope, clock: () => number) {
  let gsap: Gsap | undefined;
  let disposed = false;

  const tweens = new Map<Element, ActiveTween>();

  const initialize = (library: Gsap): void => {
    if (disposed || !root.isConnected || gsap) return;
    gsap = library;
    root.setAttribute('data-k66-gsap', 'ready');
  };

  void preloadWorkbenchMotion().then((library) => { if (library) initialize(library); });

  const finish = (node: Element, current: ActiveTween) => {
    current.context.revert();
    current.timeline.kill();
    tweens.delete(node);
    current.onFinish?.();
  };
  let guidePlayback: { timeline: Timeline; context: Context; start: number; cursor: { progress: number }; path: SVGPathElement; marker: SVGCircleElement; length: number } | undefined;

  const stop = () => {
    guidePlayback?.context.revert();
    guidePlayback?.timeline.kill();
    guidePlayback = undefined;

    for (const [node, current] of tweens) finish(node, current);
  };

  const play = (node: Element, effect: Effect, offset?: Vars) => {
    if (!motionOn() || disposed || !root.contains(node)) return;
    if (!gsap) return;
    const old = tweens.get(node);
    if (old) finish(node, old);
    const effectVars = definitions[effect];
    const timeline = gsap.timeline({ paused: true });
    // Own one context per live timeline so completed gestures release their targets immediately.
    const localContext = gsap.context(() => {
      timeline.fromTo(node, { transformOrigin: '50% 50%', ...effectVars.from, ...offset },
        { ...effectVars.to, duration: effectVars.duration, ease: 'power2.out' });
    }, root);
    tweens.set(node, { timeline, context: localContext, start: clock(), duration: effectVars.duration });
    timeline.totalTime(0, true);
    root.setAttribute('data-k66-gsap', effect);
  };

  const dispose = scope.own(() => {
    disposed = true;
    stop();
    root.removeAttribute('data-k66-gsap');
  });

  return {
    bindGrip: (node: Element) => play(node, 'grip'),
    openStorage: (node: Element, opening: boolean) => play(node, opening ? 'openStorage' : 'closeStorage'),
    turnPage: (node: Element) => play(node, 'turnPage'),
    returnFood: (node: Element, dx: number, dy: number) => play(node, 'returnFood', { x: dx, y: dy }),
    pour: (node: Element) => play(node, 'pour'),
    cut: (node: Element) => play(node, 'cut'),
    flip: (node: Element) => play(node, 'flip'),
    serve: (node: Element) => play(node, 'serve'),
    transition: (node: Element) => play(node, 'transition'),
    /** The node's CSS position is the shelf destination. GSAP seeks from the bag offset on the room clock. */
    receiveFood(node: Element, fromX: number, fromY: number, delayMs = 0): boolean {
      if (!gsap || !motionOn() || disposed || !root.contains(node)) return false;
      const old = tweens.get(node);
      if (old) finish(node, old);
      const delay = Math.max(0, Math.min(160, delayMs)) / 1000;
      const timeline = gsap.timeline({ paused: true });
      const context = gsap.context(() => {
        timeline.fromTo(node, { x: fromX, y: fromY, scale: 1, opacity: 0, transformOrigin: '50% 50%' }, {
          x: fromX * .47, y: fromY * .5 - 26, scale: .88, opacity: 1, duration: .19, ease: 'power2.out',
        }, delay).to(node, { x: 0, y: 0, scale: .48, opacity: 0, duration: .2, ease: 'power2.in' });
      }, root);
      tweens.set(node, { timeline, context, start: clock(), duration: delay + .39, onFinish: () => node.remove() });
      timeline.totalTime(0, true);
      root.setAttribute('data-k66-gsap', 'receive-food');
      return true;
    },
    followGuide(path: SVGPathElement, marker: SVGCircleElement): void {
      if (!gsap || !motionOn() || disposed) return;
      guidePlayback?.context.revert();
      guidePlayback?.timeline.kill();
      const cursor = { progress: 0 };
      const timeline = gsap.timeline({ paused: true });
      const context = gsap.context(() => {
        timeline.to(cursor, { progress: 1, duration: 1.3, ease: 'none' });
      }, root);
      guidePlayback = { timeline, context, start: clock(), cursor, path, marker, length: path.getTotalLength() };
    },
    seek(): void {
      if (!motionOn()) { if (tweens.size || guidePlayback) stop(); return; }
      const t = clock();
      if (guidePlayback) {
        const play = guidePlayback;
        const elapsed = Math.max(0, (t - play.start) / 1000);
        if (elapsed >= 1.3 || !play.marker.isConnected) {
          play.context.revert();
          play.timeline.kill();
          guidePlayback = undefined;
        } else {
          play.timeline.totalTime(elapsed, true);
          const point = play.path.getPointAtLength(play.cursor.progress * play.length);
          play.marker.setAttribute('cx', String(point.x));
          play.marker.setAttribute('cy', String(point.y));
        }
      }
      for (const [node, current] of tweens) {
        const elapsed = Math.max(0, (t - current.start) / 1000);
        if (elapsed >= current.duration || !node.isConnected) finish(node, current);
        else current.timeline.totalTime(elapsed, true);
      }
    },
    stop,
    dispose,
  };
}

/**
 * A physical door seeks using its authoritative openness. There is no second
 * frame loop and initialization never changes its position. Motion settings
 * or an unavailable chunk leave the same deterministic renderer available.
 */
export function createDoorMotion(root: Element, scope: SceneScope, apply: (ratio: number) => void) {
  const sample = { openness: 0 };
  let timeline: Timeline | undefined;
  let context: ReturnType<Gsap['context']> | undefined;
  let disposed = false;
  let requested = false;

  const load = () => {
    if (requested) return;
    requested = true;
    void preloadWorkbenchMotion().then(library => {
      if (disposed || !library || !root.isConnected) return;
      context = library.context(() => {
        timeline = library.timeline({ paused: true });
        timeline.fromTo(sample, { openness: 0 }, { openness: 1, duration: 1, ease: 'none' });
      }, root);
    });
  };

  const dispose = scope.own(() => {
    disposed = true;
    context?.revert();
    timeline = undefined;
    context = undefined;
    root.removeAttribute('data-door-gsap');
  });

  return {
    seek(ratio: number): void {
      if (disposed) return;
      const animate = motionOn();
      if (animate && ratio > 0) load();
      if (!timeline || !animate) {
        root.removeAttribute('data-door-gsap');
        apply(ratio);
        return;
      }
      timeline.progress(ratio, true);
      apply(sample.openness);
      if (!root.hasAttribute('data-door-gsap')) root.setAttribute('data-door-gsap', 'true');
    },
    dispose,
  };
}


/** Scene effects borrow the visible world frame. Their GSAP timelines stay paused. */
export interface SceneEffectClock {
  onTick(listener: (dtMs: number) => void): () => void;
  onCommit(listener: () => void): () => void;
}

interface MotionKeyframe {
  readonly phase: number;
  readonly value: number;
}

const linearProgress = [{ phase: 0, value: 0 }, { phase: 1, value: 1 }] as const;

/**
 * Samples a scalar timeline on a caller's clock. A missing or pending chunk
 * yields the same keyframe values, so loading mid-flight cannot jump.
 * Sampling never invokes callbacks or advances game state.
 */
export function createKeyframeSampler(
  durationMs: number,
  frames: readonly [MotionKeyframe, ...MotionKeyframe[]] = linearProgress,
) {
  const duration = Math.max(1, Number.isFinite(durationMs) ? durationMs : 1) / 1000;
  const target = { value: frames[0].value };
  let timeline: Timeline | undefined;
  let context: Context | undefined;
  let requested = false;
  let disposed = false;

  function initialize(library: Gsap): void {
    if (disposed || timeline) return;
    context = library.context(() => {
      const animation = library.timeline({ paused: true });
      for (let i = 1; i < frames.length; i += 1) {
        const previous = frames[i - 1];
        const next = frames[i];
        animation.fromTo(target, { value: previous.value }, {
          value: next.value, duration: (next.phase - previous.phase) * duration,
          ease: 'none', immediateRender: false,
        }, previous.phase * duration);
      }
      timeline = animation;
    });
  }

  function fallback(phase: number): number {
    for (let i = 1; i < frames.length; i += 1) {
      const right = frames[i];
      if (phase > right.phase) continue;
      const left = frames[i - 1];
      const fraction = (phase - left.phase) / (right.phase - left.phase);
      return left.value + (right.value - left.value) * fraction;
    }
    return frames[frames.length - 1].value;
  }

  return {
    get usesGsap(): boolean { return timeline !== undefined; },
    sample(elapsedMs: number, enabled: boolean): number {
      const phase = Math.max(0, Math.min(1, elapsedMs / (duration * 1000)));
      if (enabled && !disposed) {
        if (!requested) {
          requested = true;
          void preloadWorkbenchMotion().then((library) => { if (library) initialize(library); });
        }
        if (timeline) {
          timeline.totalTime(phase * duration, true);
          return target.value;
        }
      }
      return fallback(phase);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      context?.revert();
      timeline?.kill();
      timeline = undefined;
      context = undefined;
    },
  };
}

const pulseOpacity = [{ phase: 0, value: .9 }, { phase: .35, value: .75 }, { phase: 1, value: 0 }] as const;

interface ScenePulseProfile {
  /** A static inspection cue can remain readable when motion is disabled. */
  readonly reducedDurationMs?: number;
  readonly opacityFrames?: readonly [MotionKeyframe, ...MotionKeyframe[]];
  readonly durationMs?: number;
  /** Non-interactive SVG feedback shapes can be revealed by an ancestor marker. */
  readonly revealAttribute?: string;
}

interface OpacityBinding {
  node: SVGElement;
  owner: SVGElement;
  savedOpacity: string | null;
  savedMarker: string | null;
}

/** A short opacity cue that can follow a replacement node without restarting. */
export function createSceneOpacityPulse(scope: SceneScope, clock: SceneEffectClock, profile: ScenePulseProfile = {}) {
  let current: {
    binding: OpacityBinding;
    readonly durationMs: number;
    readonly sampler: ReturnType<typeof createKeyframeSampler>;
    elapsedMs: number;
    reduced: boolean;
  } | undefined;

  const restore = (binding: OpacityBinding) => {
    if (binding.savedOpacity === null) binding.node.removeAttribute('opacity');
    else binding.node.setAttribute('opacity', binding.savedOpacity);
    if (profile.revealAttribute) {
      if (binding.savedMarker === null) binding.owner.removeAttribute(profile.revealAttribute);
      else binding.owner.setAttribute(profile.revealAttribute, binding.savedMarker);
    }
  };

  const bind = (node: SVGElement, owner: SVGElement): OpacityBinding => {
    const marker = profile.revealAttribute;
    const savedMarker = marker ? owner.getAttribute(marker) : null;
    if (marker) owner.setAttribute(marker, 'true');
    return { node, owner, savedOpacity: node.getAttribute('opacity'), savedMarker };
  };

  const clear = () => {
    const pulse = current;
    if (!pulse) return;
    current = undefined;
    pulse.sampler.dispose();
    restore(pulse.binding);
  };

  const paint = () => {
    const pulse = current;
    if (!pulse) return;
    const animated = motionOn();
    if (!animated && !pulse.reduced) {
      pulse.reduced = true;
      pulse.elapsedMs = 0;
      pulse.sampler.dispose();
    }
    if (!pulse.binding.node.isConnected || pulse.elapsedMs >= (pulse.reduced ? profile.reducedDurationMs ?? 45 : pulse.durationMs)) {
      clear();
      return;
    }
    const opacity = pulse.reduced ? .85 : pulse.sampler.sample(pulse.elapsedMs, animated);
    const value = opacity.toFixed(3);
    if (pulse.binding.node.getAttribute('opacity') !== value) pulse.binding.node.setAttribute('opacity', value);
  };

  scope.own(clock.onTick((dtMs) => {
    if (current && Number.isFinite(dtMs) && dtMs > 0) current.elapsedMs += dtMs;
  }));
  scope.own(clock.onCommit(paint));
  scope.own(clear);

  const play = (node: SVGElement, durationMs = profile.durationMs ?? 450, owner = node): void => {
    clear();
    if (!scope.active || !node.isConnected || !owner.isConnected) return;
    const reduced = !motionOn();
    const duration = Math.max(45, Number.isFinite(durationMs) ? durationMs : 450);
    current = {
      binding: bind(node, owner), durationMs: duration,
      sampler: createKeyframeSampler(duration, profile.opacityFrames ?? pulseOpacity), elapsedMs: 0, reduced,
    };
    node.setAttribute('opacity', reduced ? '.85' : '.9');
  };

  return Object.assign(play, {
    activeOwner: (): SVGElement | null => current?.binding.owner ?? null,
    clear,
    retarget(node: SVGElement | null, owner = node): void {
      const pulse = current;
      if (!pulse) return;
      if (!node?.isConnected || !owner?.isConnected) { clear(); return; }
      if (node === pulse.binding.node && owner === pulse.binding.owner) return;
      restore(pulse.binding);
      pulse.binding = bind(node, owner);
      paint();
    },
  });
}

/**
 * 时钟驱动的 GSAP 秋千摆动控制器（零独立 ticker / rAF，严格由 SceneRuntime.onTick 推进 paused 时间线）：
 * - 空闲时静止；坐上秋千后轻摆，点 Push Higher! 平滑加大摆幅并自然衰减；
 * - 全部动画包裹在 gsap.context(..., root) 内，卸载时干净 revert；
 * - 遵守 motionOn()，关闭动效时直接归零。
 */
export function createSwingMotion(
  root: Element,
  scope: SceneScope,
  onAngle: (angleDeg: number) => void,
) {
  const state = { angle: 0 };
  let timeline: Timeline | undefined;
  let context: Context | undefined;
  let active = false;
  let elapsedSec = 0;
  let durationSec = 0;
  let amplitude = 0;
  let pendingAmp: number | null = null;
  let disposed = false;
  let gsap: Gsap | undefined;
  let loading = false;

  const emit = () => {
    if (!disposed) onAngle(state.angle);
  };

  const clearTimeline = () => {
    context?.revert();
    timeline?.kill();
    context = undefined;
    timeline = undefined;
    active = false;
    elapsedSec = 0;
    durationSec = 0;
  };

  const buildPendulum = (targetAmp: number) => {
    if (disposed || !motionOn()) {
      clearTimeline();
      amplitude = 0;
      pendingAmp = null;
      state.angle = 0;
      emit();
      return;
    }
    const clamped = Math.min(26, Math.max(0, targetAmp));
    amplitude = clamped;
    if (!gsap) {
      pendingAmp = clamped;
      if (!loading) {
        loading = true;
        void preloadWorkbenchMotion().then((lib) => {
          loading = false;
          if (!lib || disposed) return;
          gsap = lib;
          if (pendingAmp !== null) {
            const next = pendingAmp;
            pendingAmp = null;
            buildPendulum(next);
          }
        });
      }
      return;
    }
    pendingAmp = null;
    const startAngle = state.angle;
    clearTimeline();
    if (clamped <= 0.2) {
      state.angle = startAngle;
      if (Math.abs(startAngle) < 0.05) {
        state.angle = 0;
        emit();
        return;
      }
      context = gsap.context(() => {
        timeline = gsap!.timeline({ paused: true });
        timeline.fromTo(
          state,
          { angle: startAngle },
          { angle: 0, duration: 0.4, ease: 'power2.out' },
        );
      }, root);
      durationSec = timeline?.duration() ?? 0.4;
      elapsedSec = 0;
      active = durationSec > 0;
      timeline?.totalTime(0, true);
      emit();
      return;
    }
    const peaks = [clamped, clamped * 0.72, clamped * 0.45, clamped * 0.22];
    context = gsap.context(() => {
      timeline = gsap!.timeline({ paused: true });
      timeline.fromTo(
        state,
        { angle: startAngle },
        { angle: -clamped, duration: 0.42, ease: 'sine.inOut' },
      );
      let dir = 1;
      for (const peak of peaks) {
        timeline.to(state, { angle: dir * peak, duration: 0.78, ease: 'sine.inOut' });
        dir = -dir;
      }
      timeline.to(state, { angle: 0, duration: 0.5, ease: 'power2.out' });
    }, root);
    durationSec = timeline?.duration() ?? 0;
    elapsedSec = 0;
    active = durationSec > 0;
    timeline?.totalTime(0, true);
    root.setAttribute('data-swing-gsap', 'true');
    emit();
  };

  const dispose = scope.own(() => {
    disposed = true;
    pendingAmp = null;
    amplitude = 0;
    clearTimeline();
    state.angle = 0;
    root.removeAttribute('data-swing-gsap');
  });

  return {
    get angle(): number {
      return state.angle;
    },
    start(amp = 11): void {
      buildPendulum(amp);
    },
    pushHigher(): void {
      buildPendulum(Math.min(26, Math.max(15, amplitude + 7)));
    },
    stop(): void {
      amplitude = 0;
      pendingAmp = null;
      if (!gsap || !motionOn() || disposed || Math.abs(state.angle) < 0.05) {
        clearTimeline();
        state.angle = 0;
        emit();
        return;
      }
      const startAngle = state.angle;
      clearTimeline();
      context = gsap.context(() => {
        timeline = gsap!.timeline({ paused: true });
        timeline.fromTo(
          state,
          { angle: startAngle },
          { angle: 0, duration: 0.4, ease: 'power2.out' },
        );
      }, root);
      durationSec = timeline?.duration() ?? 0.4;
      elapsedSec = 0;
      active = durationSec > 0;
      timeline?.totalTime(0, true);
      emit();
    },
    tick(dtMs: number): void {
      if (!active || !timeline || disposed) return;
      if (!motionOn()) {
        clearTimeline();
        amplitude = 0;
        state.angle = 0;
        emit();
        return;
      }
      elapsedSec += Math.max(0, Math.min(100, dtMs)) / 1000;
      const clampedT = Math.min(elapsedSec, durationSec);
      timeline.totalTime(clampedT, true);
      emit();
      if (elapsedSec >= durationSec) {
        clearTimeline();
        amplitude = 0;
        state.angle = 0;
        emit();
      }
    },
    dispose,
  };
}
