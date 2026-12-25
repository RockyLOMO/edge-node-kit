import { motionOn } from '../feedback';
import type { SceneScope } from '../scope';

type Confetti = typeof import('canvas-confetti');
export interface CookingCelebration {
  readonly eventId?: string;
  readonly firstTime: boolean;
  readonly replayed: boolean;
}

const seen = new Set<string>();
const COLORS = ['#f8968f', '#91d9bc', '#ffe49a'];
let modulePromise: Promise<Confetti | null> | undefined;

export function preloadKitchenCelebration(): Promise<Confetti | null> {
  return modulePromise ??= import('canvas-confetti').then(({ default: confetti }) => confetti, () => {
    modulePromise = undefined;
    return null;
  });
}

export function createKitchenCelebration(root: HTMLElement, scope: SceneScope) {
  let instance: ReturnType<Confetti['create']> | undefined;
  let canvas: HTMLCanvasElement | undefined;
  let timeout: number | undefined;
  let generation = 0;

  const reset = () => {
    generation += 1;
    if (timeout !== undefined) { window.clearTimeout(timeout); timeout = undefined; }
    instance?.reset();
    instance = undefined;
    canvas?.remove();
    canvas = undefined;
  };
  scope.own(reset);
  const query = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  if (query) scope.listen(query, 'change', () => { if (!motionOn()) reset(); });
  const observer = new MutationObserver(() => { if (!motionOn()) reset(); });
  observer.observe(document.documentElement, { attributeFilter: ['data-motion'] });
  scope.own(() => observer.disconnect());

  return {
    reset,
    async show(event: CookingCelebration, plate: Element): Promise<void> {
      const id = event.eventId;
      if (!id || !event.firstTime || event.replayed || seen.has(id) || !root.isConnected || !scope.active) return;
      seen.add(id);
      if (seen.size > 256) seen.delete(seen.values().next().value!);
      reset();
      if (!motionOn() || document.hidden) return;
      const token = generation;
      const confetti = await preloadKitchenCelebration();
      if (!confetti || token !== generation || !scope.active || !motionOn() || document.hidden || !root.isConnected) return;
      const bounds = root.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      const dish = plate.getBoundingClientRect();
      const normalize = (value: number) => Math.max(0, Math.min(1, value));
      const y = normalize((dish.top + dish.height * .46 - bounds.top) / bounds.height);
      canvas = document.createElement('canvas');
      canvas.className = 'k66-celebration';
      canvas.dataset.particles = '28';
      canvas.setAttribute('aria-hidden', 'true');
      root.append(canvas);
      instance = confetti.create(canvas, { resize: true, useWorker: false, disableForReducedMotion: true });
      for (const edge of [0, 1]) {
        void instance({
          particleCount: 14, spread: 48, startVelocity: 20, ticks: 45, colors: COLORS,
          angle: edge === 0 ? 63 : 117,
          origin: { x: normalize((dish.left + dish.width * (edge ? .88 : .12) - bounds.left) / bounds.width), y },
        });
      }
      timeout = window.setTimeout(reset, 1200);
    },
  };
}

