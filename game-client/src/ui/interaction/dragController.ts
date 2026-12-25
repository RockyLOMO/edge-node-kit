/**
 * 独立拖影层（DragGhostController）：
 * - 拖拽小物品或衣柜服饰时，不重建整屋 SVG，只在独立 DOM overlay 中以 rAF + translate3d 跟随手指；
 * - 挂载在 `.room-editor.is-live-home` 内部，自动随逻辑横屏旋转对齐；
 * - pointercancel / 方向变化 / 失焦时保证立即销毁，绝不残留“悬浮 ghost”。
 */
import { h, mount } from '../dom';
import type { SceneScope } from '../scope';

export class DragGhostController {
  readonly el: HTMLElement;
  private active = false;
  private targetX = 0;
  private targetY = 0;
  private rafId = 0;

  constructor(scope: SceneScope) {
    this.el = h('div', {
      class: 'home-drag-ghost',
      'aria-hidden': 'true',
      hidden: true,
    });
    scope.own(() => this.clear());
  }

  get isActive(): boolean {
    return this.active;
  }

  start(content: Node, logicalX: number, logicalY: number, label?: string): void {
    this.active = true;
    this.targetX = logicalX;
    this.targetY = logicalY;
    mount(
      this.el,
      h('div', { class: 'home-drag-ghost-art' }, content),
      label ? h('span', { class: 'home-drag-ghost-label' }, label) : null,
    );
    this.el.hidden = false;
    this.el.style.transform = `translate3d(${Math.round(logicalX)}px, ${Math.round(logicalY)}px, 0) translate(-50%, -50%)`;
  }

  move(logicalX: number, logicalY: number): void {
    if (!this.active) return;
    this.targetX = logicalX;
    this.targetY = logicalY;
    if (this.rafId) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0;
      if (!this.active) return;
      this.el.style.transform = `translate3d(${Math.round(this.targetX)}px, ${Math.round(this.targetY)}px, 0) translate(-50%, -50%)`;
    });
  }

  clear(): void {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.active = false;
    this.el.hidden = true;
    mount(this.el);
  }
}
