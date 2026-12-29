/**
 * 独立拖影层（DragGhostController）：
 * - 拖拽小物品或衣柜服饰时，不重建整屋 SVG，只在独立 DOM overlay 中以 rAF + translate3d 跟随手指；
 * - 挂载在 `.room-editor.is-live-home` 内部，自动随逻辑横屏旋转对齐；
 * - pointercancel / 方向变化 / 失焦时保证立即销毁，绝不残留“悬浮 ghost”。
 */
import { h, mount } from '../dom';
import type { SceneScope } from '../scope';

export interface DragGhostGpuAdapter {
  /** 返回 true 表示 GPU 接管拖影（DOM 拖影视觉隐藏、保留 DOM 节点与 hidden 状态供 E2E/可访问性） */
  start(content: Node, logicalX: number, logicalY: number): boolean;
  /** 返回 true 跳过逐帧 DOM style.transform 写入 */
  move(logicalX: number, logicalY: number): boolean;
  end(): void;
}

export class DragGhostController {
  readonly el: HTMLElement;
  private active = false;
  private targetX = 0;
  private targetY = 0;
  private rafId = 0;
  private gpuAdapter: DragGhostGpuAdapter | null = null;
  private usingGpu = false;

  constructor(scope: SceneScope) {
    this.el = h('div', {
      class: 'home-drag-ghost',
      'aria-hidden': 'true',
      hidden: true,
    });
    scope.own(() => this.clear());
  }

  setGpuAdapter(adapter: DragGhostGpuAdapter | null): void {
    this.gpuAdapter = adapter;
    if (!adapter && this.usingGpu) this.clear();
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
    this.usingGpu = Boolean(this.gpuAdapter?.start(content, logicalX, logicalY));
    this.el.classList.toggle('is-gpu-preview', this.usingGpu);
    if (!this.usingGpu) {
      this.el.style.transform = `translate3d(${Math.round(logicalX)}px, ${Math.round(logicalY)}px, 0) translate(-50%, -50%)`;
    }
  }

  move(logicalX: number, logicalY: number): void {
    if (!this.active) return;
    this.targetX = logicalX;
    this.targetY = logicalY;
    if (this.usingGpu && this.gpuAdapter?.move(logicalX, logicalY)) return;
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
    if (this.usingGpu) this.gpuAdapter?.end();
    this.usingGpu = false;
    this.el.classList.remove('is-gpu-preview');
    this.active = false;
    this.el.hidden = true;
    mount(this.el);
  }
}
