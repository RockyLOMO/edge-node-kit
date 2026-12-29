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
  sew: { duration: .32, from: { y: -5, scaleY: .92 }, to: { y: 0, scaleY: 1 } },
  iron: { duration: .36, from: { x: -6, scaleX: .96, opacity: .85 }, to: { x: 0, scaleX: 1, opacity: 1 } },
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
  const valueEntries: Array<{ obj: { t: number }; timeline: Timeline; context: Context; start: number; duration: number; onSample: (v: number) => void; from: number; to: number }> = [];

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
    for (const entry of valueEntries.splice(0)) {
      entry.context.revert();
      entry.timeline.kill();
    }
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
    sew: (node: Element) => play(node, 'sew'),
    iron: (node: Element) => play(node, 'iron'),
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
      for (let i = valueEntries.length - 1; i >= 0; i -= 1) {
        const ve = valueEntries[i]!;
        const elapsed = Math.max(0, (t - ve.start) / 1000);
        if (elapsed >= ve.duration) {
          valueEntries.splice(i, 1);
          ve.context.revert();
          ve.timeline.kill();
          ve.onSample(ve.to);
        } else {
          ve.timeline.totalTime(elapsed, true);
        }
      }
    },
    /** 通用数值比例补间（供 GSAP 帘布拉合 / 滑杆手感；seek 由工作台时钟统一推进，motionOn=false 立即切终态） */
    tweenValue(from: number, to: number, durationMs: number, onSample: (v: number) => void, ease = 'power2.inOut'): { cancel(): void } {
      if (!motionOn() || !gsap || disposed) {
        onSample(to);
        return { cancel: () => undefined };
      }
      const durationSec = Math.max(0.04, durationMs / 1000);
      const obj = { t: 0 };
      const tl = gsap.timeline({ paused: true });
      const context = gsap.context(() => {
        tl.fromTo(obj, { t: 0 }, { t: 1, duration: durationSec, ease, immediateRender: false, onUpdate: () => onSample(from + (to - from) * obj.t) }, 0);
      }, root);
      const entry = { obj, timeline: tl, context, start: clock(), duration: durationSec, onSample, from, to };
      valueEntries.push(entry);
      tl.totalTime(0, true);
      return {
        cancel: () => {
          const idx = valueEntries.indexOf(entry);
          if (idx >= 0) valueEntries.splice(idx, 1);
          entry.context.revert();
          entry.timeline.kill();
        },
      };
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


// ───────────────────── 76 号：全游戏统一时间线中心（同时驱动 DOM 与 Pixi） ─────────────────────

export const OCCLUSION_FADE_ALPHA = 0.38;
export const OCCLUSION_FADE_IN_MS = 160;
export const OCCLUSION_FADE_OUT_MS = 240;

/** Pixi v8 Container / Sprite / Mesh 通用最小形状（运行时用鸭式判定，避免在类型层耦合具体类） */
export interface PixiMotionNode {
  x: number;
  y: number;
  alpha: number;
  rotation: number;
  scale: { x: number; y: number };
}

export type MotionNodeTarget = Element | PixiMotionNode;

export function isPixiMotionNode(target: unknown): target is PixiMotionNode {
  if (!target || typeof target !== 'object') return false;
  const t = target as Partial<PixiMotionNode> & { nodeType?: unknown };
  return t.nodeType === undefined && typeof t.x === 'number' && typeof t.alpha === 'number' &&
    typeof t.rotation === 'number' && Boolean(t.scale) && typeof t.scale === 'object' && typeof t.scale.x === 'number';
}

export function preloadMotionTimeline(): Promise<Gsap | null> {
  return preloadWorkbenchMotion();
}

/** 保留 createWorkbenchMotion 旧名，同时对外提供统一的 createMotionTimeline 名字 */
export const createMotionTimeline = createWorkbenchMotion;

/**
 * 物品飞行 / 推车滑行的 GSAP 关键帧曲线采样器（把原先 itemMotionController 手写的三次抛物线和 smoothstep01
 * 收口到唯一 gsap 模块）。纯数值采样，不触发业务回调。
 */
export function createItemTravelSampler(
  durationMs: number,
  opts: { readonly arcHeight?: number; readonly motionStyle?: 'roll' } = {},
) {
  const duration = Math.max(1, Number.isFinite(durationMs) ? durationMs : 1) / 1000;
  const arc = opts.motionStyle === 'roll' ? 0 : Math.max(0, opts.arcHeight ?? 0);
  const target = { phase: 0 };
  let timeline: Timeline | undefined;
  let context: Context | undefined;
  let requested = false;
  let disposed = false;

  function initialize(library: Gsap): void {
    if (disposed || timeline) return;
    context = library.context(() => {
      const tl = library.timeline({ paused: true });
      tl.fromTo(target, { phase: 0 }, { phase: 1, duration, ease: 'none', immediateRender: false }, 0);
      timeline = tl;
    });
  }

  return {
    get usesGsap(): boolean { return timeline !== undefined; },
    /** Returns normalized horizontal progress (0..1), vertical arc lift (world px), and scale. */
    sample(elapsedMs: number, enabled: boolean): { x: number; yLift: number; scale: number } {
      if (!enabled) return { x: 1, yLift: 0, scale: 1 };
      const p = Math.max(0, Math.min(1, elapsedMs / (duration * 1000)));
      let phase = p;
      if (!disposed) {
        if (!requested) {
          requested = true;
          void preloadMotionTimeline().then((lib) => { if (lib) initialize(lib); });
        }
        if (timeline) {
          timeline.totalTime(p * duration, true);
          phase = target.phase;
        }
      }
      const easedX = opts.motionStyle === 'roll' ? phase * phase * (3 - 2 * phase) : 1 - (1 - phase) ** 3;
      const yLift = arc * 4 * phase * (1 - phase);
      const scale = arc > 0 ? 1 + Math.sin(phase * Math.PI) * 0.14 : 1;
      return { x: easedX, yLift, scale };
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

export interface MotionRunnerHandle {
  cancel(): void;
  readonly done: boolean;
}

interface RunnerEntry {
  readonly handle: { done: boolean; cancel: () => void };
  readonly timeline: Timeline;
  readonly context: Context;
  readonly durationSec: number;
  readonly applyFinal: () => void;
  readonly onFinish?: () => void;
  elapsedSec: number;
}

const SQUISH_PRESETS: Record<'tap' | 'place' | 'pet', { duration: number; frames: ReadonlyArray<readonly [number, number, number]>; eases: readonly string[] }> = {
  tap: { duration: 0.26, frames: [[1.12, 0.88, 0], [0.96, 1.04, 0.42], [1, 1, 1]], eases: ['power2.out', 'back.out(1.6)'] },
  place: { duration: 0.34, frames: [[1.2, 0.8, 0], [0.95, 1.06, 0.45], [1, 1, 1]], eases: ['power2.out', 'sine.out'] },
  pet: { duration: 0.38, frames: [[0.92, 1.1, 0], [1.06, 0.95, 0.52], [1, 1, 1]], eases: ['sine.out', 'sine.inOut'] },
};

/**
 * 可见时钟驱动的统一时间线执行器（DOM 与 Pixi 共用）。
 * - 所有时间线 paused，由唯一一个 SceneScope 托管 rAF 在存在活动项时采样 totalTime；空闲时 pause，不累积 disposer；
 * - motionOn() === false 时立即静态切到目标终态并 revert 时间线，不播中间帧；
 * - 绝不用 GSAP onComplete 发权威业务命令：完成回调由可见时钟推进结束后触发，且只用于视觉清理或调用方显式回调。
 */
export function createMotionRunner(scope: SceneScope, clock?: () => number) {
  let gsap: Gsap | undefined;
  let disposed = false;
  let elapsedClock = 0;
  const entries = new Set<RunnerEntry>();

  const raf = scope.raf((dtMs, now) => {
    const t = clock ? clock() : now;
    pump(dtMs, t);
  }, { pauseWhenHidden: true, pauseWhenOverlay: false });
  raf.pause();

  void preloadMotionTimeline().then((lib) => {
    if (lib && !disposed) gsap = lib;
  });

  function pump(dtMs: number, now: number): void {
    if (disposed || entries.size === 0) {
      raf.pause();
      return;
    }
    const animated = motionOn();
    const dtSec = Math.max(0, Math.min(100, Number.isFinite(dtMs) ? dtMs : 0)) / 1000;
    for (const entry of [...entries]) {
      if (!animated) {
        settle(entry, true);
        continue;
      }
      entry.elapsedSec += dtSec;
      if (entry.elapsedSec >= entry.durationSec) {
        settle(entry, false);
      } else {
        entry.timeline.totalTime(entry.elapsedSec, true);
      }
    }
    void now;
    if (entries.size === 0) raf.pause();
  }

  function settle(entry: RunnerEntry, jumped: boolean): void {
    if (entry.handle.done) return;
    entry.handle.done = true;
    entries.delete(entry);
    entry.context.revert();
    entry.timeline.kill();
    entry.applyFinal();
    void jumped;
    entry.onFinish?.();
  }

  function addTracked(entryInit: Omit<RunnerEntry, 'handle' | 'elapsedSec'>): MotionRunnerHandle {
    const handle: { done: boolean; cancel: () => void } = { done: false, cancel: () => undefined };
    const entry: RunnerEntry = { ...entryInit, handle, elapsedSec: 0 };
    handle.cancel = () => settle(entry, false);
    entries.add(entry);
    entry.timeline.totalTime(0, true);
    raf.resume();
    return handle;
  }

  function buildTimeline(build: (lib: Gsap, tl: Timeline) => void): { timeline: Timeline; context: Context } {
    const lib = gsap!;
    const tl = lib.timeline({ paused: true });
    const context = lib.context(() => { build(lib, tl); });
    return { timeline: tl, context };
  }

  return {
    get activeCount(): number { return entries.size; },

    /**
     * 物品抛物线飞入（DOM 或 Pixi 节点）。坐标为节点目标坐标系。
     */
    flyItem(
      node: MotionNodeTarget,
      from: { x: number; y: number },
      to: { x: number; y: number },
      opts: { arc?: number; durationMs?: number; onArrive?: () => void } = {},
    ): MotionRunnerHandle {
      const durationMs = Math.max(80, opts.durationMs ?? 360);
      const durationSec = durationMs / 1000;
      const arc = Math.max(0, opts.arc ?? 48);
      const applyFinal = () => {
        if (isPixiMotionNode(node)) { node.x = to.x; node.y = to.y; node.scale.x = 1; node.scale.y = 1; }
        else if (gsap) gsap.set(node, { x: 0, y: 0, scaleX: 1, scaleY: 1 });
        opts.onArrive?.();
      };
      if (!motionOn() || !gsap || disposed) {
        applyFinal();
        const h = { done: true, cancel: () => undefined };
        return h;
      }
      const p = { t: 0 };
      const applyAt = () => {
        const t = Math.max(0, Math.min(1, p.t));
        const ease = 1 - (1 - t) ** 3;
        const x = from.x + (to.x - from.x) * ease;
        const y = from.y + (to.y - from.y) * ease - 4 * t * (1 - t) * arc;
        const s = 1 + Math.sin(t * Math.PI) * 0.14;
        if (isPixiMotionNode(node)) {
          node.x = x; node.y = y; node.scale.x = s; node.scale.y = s;
        } else {
          gsap!.set(node, { x, y, scaleX: s, scaleY: s });
        }
      };
      const { timeline, context } = buildTimeline((_lib, tl) => {
        tl.fromTo(p, { t: 0 }, { t: 1, duration: durationSec, ease: 'none', immediateRender: false, onUpdate: applyAt }, 0);
      });
      return addTracked({ timeline, context, durationSec, applyFinal });
    },

    rollItem(
      node: MotionNodeTarget,
      from: { x: number; y: number },
      to: { x: number; y: number },
      opts: { durationMs?: number; onArrive?: () => void } = {},
    ): MotionRunnerHandle {
      const durationMs = Math.max(80, opts.durationMs ?? 300);
      const durationSec = durationMs / 1000;
      const applyFinal = () => {
        if (isPixiMotionNode(node)) { node.x = to.x; node.y = to.y; }
        else if (gsap) gsap.set(node, { x: 0, y: 0 });
        opts.onArrive?.();
      };
      if (!motionOn() || !gsap || disposed) {
        applyFinal();
        return { done: true, cancel: () => undefined };
      }
      const { timeline, context } = buildTimeline((_lib, tl) => {
        if (isPixiMotionNode(node)) {
          tl.fromTo(node, { x: from.x, y: from.y }, { x: to.x, y: to.y, duration: durationSec, ease: 'sine.inOut', immediateRender: false }, 0);
        } else {
          tl.fromTo(node, { x: 0, y: 0 }, { x: to.x - from.x, y: to.y - from.y, duration: durationSec, ease: 'sine.inOut', immediateRender: false }, 0);
        }
      });
      return addTracked({ timeline, context, durationSec, applyFinal });
    },

    /** 触碰 / 落位果冻缩放（Squash & Stretch） */
    squish(node: MotionNodeTarget, kind: 'tap' | 'place' | 'pet' = 'tap'): MotionRunnerHandle {
      const preset = SQUISH_PRESETS[kind];
      const applyFinal = () => {
        if (isPixiMotionNode(node)) { node.scale.x = 1; node.scale.y = 1; }
        else if (gsap) gsap.set(node, { scaleX: 1, scaleY: 1, clearProps: 'transform' });
      };
      if (!motionOn() || !gsap || disposed) {
        applyFinal();
        return { done: true, cancel: () => undefined };
      }
      const { timeline, context } = buildTimeline((_lib, tl) => {
        const target = isPixiMotionNode(node) ? node.scale : node;
        for (let i = 1; i < preset.frames.length; i += 1) {
          const prev = preset.frames[i - 1]!;
          const next = preset.frames[i]!;
          const segDur = preset.duration * (next[2] - prev[2]);
          const fromVars = isPixiMotionNode(node) ? { x: prev[0], y: prev[1] } : { scaleX: prev[0], scaleY: prev[1] };
          const toVars = isPixiMotionNode(node) ? { x: next[0], y: next[1] } : { scaleX: next[0], scaleY: next[1] };
          tl.fromTo(target, fromVars, { ...toVars, duration: segDur, ease: preset.eases[i - 1], immediateRender: false }, preset.duration * prev[2]);
        }
      });
      return addTracked({ timeline, context, durationSec: preset.duration, applyFinal });
    },

    /** 屋顶 / 树冠星露谷式遮挡淡化（alpha: 0.38，160ms 淡入 / 240ms 恢复） */
    fadeOcclusion(node: MotionNodeTarget, occluded: boolean, baseAlpha = 1): MotionRunnerHandle {
      const targetAlpha = occluded ? OCCLUSION_FADE_ALPHA : baseAlpha;
      const durationSec = (occluded ? OCCLUSION_FADE_IN_MS : OCCLUSION_FADE_OUT_MS) / 1000;
      const applyFinal = () => {
        if (isPixiMotionNode(node)) node.alpha = targetAlpha;
        else (node as HTMLElement).style.opacity = String(targetAlpha);
      };
      if (!motionOn() || !gsap || disposed) {
        applyFinal();
        return { done: true, cancel: () => undefined };
      }
      const { timeline, context } = buildTimeline((_lib, tl) => {
        const target = isPixiMotionNode(node) ? node : node;
        const prop = isPixiMotionNode(node) ? 'alpha' : 'opacity';
        tl.fromTo(target, { [prop]: isPixiMotionNode(node) ? node.alpha : baseAlpha }, { [prop]: targetAlpha, duration: durationSec, ease: 'sine.out', immediateRender: false });
      });
      return addTracked({ timeline, context, durationSec, applyFinal });
    },

    /** 门 / 柜门弹性开合：数值比例补间回调（场景自行映射到 DOM 或 Pixi 节点） */
    doorOvershoot(from: number, to: number, onSample: (value: number) => void, durationMs = 340): MotionRunnerHandle {
      if (!motionOn() || !gsap || disposed) {
        onSample(to);
        return { done: true, cancel: () => undefined };
      }
      const durationSec = durationMs / 1000;
      const p = { v: 0 };
      const built = buildTimeline((_lib, tl) => {
        tl.fromTo(p, { v: 0 }, { v: 1, duration: durationSec, ease: 'back.out(1.5)', immediateRender: false, onUpdate: () => onSample(from + (to - from) * p.v) }, 0);
      });
      onSample(from);
      return addTracked({
        timeline: built.timeline, context: built.context, durationSec,
        applyFinal: () => onSample(to),
      });
    },

    /** 布帘 / 试衣帘拉合滑动：比例 0..1 补间回调 */
    curtainSlide(from: number, to: number, onSample: (ratio: number) => void, durationMs = 380): MotionRunnerHandle {
      if (!motionOn() || !gsap || disposed) {
        onSample(to);
        return { done: true, cancel: () => undefined };
      }
      const durationSec = durationMs / 1000;
      const p = { r: 0 };
      const built = buildTimeline((_lib, tl) => {
        tl.fromTo(p, { r: 0 }, { r: 1, duration: durationSec, ease: 'power2.inOut', immediateRender: false, onUpdate: () => onSample(from + (to - from) * p.r) }, 0);
      });
      onSample(from);
      return addTracked({
        timeline: built.timeline, context: built.context, durationSec,
        applyFinal: () => onSample(to),
      });
    },

    /** 通用数值补间（由 GSAP 时间线插值任意对象字段，同时支持 Pixi Container 数值字段） */
    tweenProps(target: object, from: Record<string, number>, to: Record<string, number>, durationMs: number, onSample?: () => void): MotionRunnerHandle {
      const durationSec = Math.max(0.01, durationMs / 1000);
      const applyFinal = () => {
        Object.assign(target, to);
        onSample?.();
      };
      if (!motionOn() || !gsap || disposed) {
        applyFinal();
        return { done: true, cancel: () => undefined };
      }
      const built = buildTimeline((_lib, tl) => {
        tl.fromTo(target, from, { ...to, duration: durationSec, ease: 'power2.out', immediateRender: false, onUpdate: () => onSample?.() }, 0);
      });
      return addTracked({ timeline: built.timeline, context: built.context, durationSec, applyFinal });
    },

    /** 角色/观众欢快微跳（上跳 power2.out + 落地 power2.in 两段链，结束精确复位 y=0） */
    hop(node: MotionNodeTarget, height = 14, durationMs = 360): MotionRunnerHandle {
      const durationSec = Math.max(0.12, durationMs / 1000);
      const half = durationSec / 2;
      const target = isPixiMotionNode(node) ? (node as PixiMotionNode & { position?: { x: number; y: number } }).position ?? node : node;
      const applyFinal = () => {
        if (isPixiMotionNode(node)) {
          if ('y' in target) (target as { y: number }).y = 0;
        } else if (gsap) gsap.set(node, { y: 0 });
      };
      if (!motionOn() || !gsap || disposed) {
        applyFinal();
        return { done: true, cancel: () => undefined };
      }
      const { timeline, context } = buildTimeline((_lib, tl) => {
        tl.to(target, { y: -Math.abs(height), duration: half, ease: 'power2.out', immediateRender: false }, 0)
          .to(target, { y: 0, duration: half, ease: 'power2.in', immediateRender: false }, half);
      });
      return addTracked({ timeline, context, durationSec, applyFinal });
    },

    seek(dtMs: number, now = elapsedClock + dtMs): void {
      pump(dtMs, now);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const entry of [...entries]) settle(entry, true);
      entries.clear();
      raf.stop();
    },
  };
}
