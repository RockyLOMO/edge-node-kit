/**
 * 厨房首次成菜庆祝适配器（76 号 §2.1：底层已切换为 PixiFxLayer GPU 对象池，不再使用 canvas-confetti）。
 *
 * 保留 eventId 去重、首次/非回放、root 连接、scope 活跃、motionOn() 与 document.hidden 守卫；
 * 不再临时创建/销毁 `<canvas>`，粒子统一进共享 Pixi GPU 粒子池，reset 只清本实例 tag 的粒子。
 */
import { motionOn } from '../feedback';
import type { SceneScope } from '../scope';
import { sharedScreenFx } from '../scene/rendering/pixiScreenFx';

export interface CookingCelebration {
  readonly eventId?: string;
  readonly firstTime: boolean;
  readonly replayed: boolean;
}

const seen = new Set<string>();
const FX_COLORS = [0xf8968f, 0x91d9bc, 0xffe49a, 0xa8d8ff, 0xd8b4fe];
let instanceSeq = 0;

export function preloadKitchenCelebration(): Promise<unknown> {
  return sharedScreenFx.preload();
}

export function createKitchenCelebration(root: HTMLElement, scope: SceneScope) {
  const tag = `kitchen-celebration-${++instanceSeq}`;
  const reset = (): void => {
    sharedScreenFx.clear(tag);
  };
  scope.own(reset);

  const query = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  if (query) scope.listen(query, 'change', () => { if (!motionOn()) reset(); });
  const observer = typeof MutationObserver !== 'undefined'
    ? new MutationObserver(() => { if (!motionOn()) reset(); })
    : null;
  if (observer && typeof document !== 'undefined') {
    observer.observe(document.documentElement, { attributeFilter: ['data-motion'] });
    scope.own(() => observer.disconnect());
  }

  return {
    reset,
    async show(event: CookingCelebration, plate: Element): Promise<void> {
      const id = event.eventId;
      if (!id || !event.firstTime || event.replayed || seen.has(id) || !root.isConnected || !scope.active) return;
      seen.add(id);
      if (seen.size > 256) seen.delete(seen.values().next().value!);
      reset();
      if (!motionOn() || document.hidden) return;
      const bounds = root.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      const dish = plate.getBoundingClientRect();
      const anchorX = dish.left + dish.width * 0.5;
      const anchorY = dish.top + dish.height * 0.46;
      sharedScreenFx.confettiAtClient(anchorX, anchorY, {
        countPerSide: 14,
        colors: FX_COLORS,
        tag,
        scale: 1.05,
      });
    },
  };
}
