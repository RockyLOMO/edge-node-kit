/**
 * One motion proxy shared by the scenes. Travel completes on SceneRuntime's
 * visible clock, including when the SVG layer or animation library is absent.
 */
import type { Vec2 } from '../../../core/home/roomNav';
import type { InFlightItemGuard } from '../../../core/scene/interaction/containerTransfer';
import type { SceneRenderer } from '../rendering/sceneRenderer';
import type { SceneScope } from '../../scope';
import { motionOn } from '../../feedback';
import { createItemTravelSampler, type SceneEffectClock } from '../../motion/motionTimeline';

const SVG_NS = 'http://www.w3.org/2000/svg';

export interface ItemMotionOptions {
  readonly itemKey: string;
  readonly token: number;
  readonly artworkSvg: string;
  readonly from: Vec2;
  readonly to: Vec2;
  readonly durationMs: number;
  /** Additional lift at the midpoint of the item trajectory. */
  readonly arcHeight?: number;
  /** 'roll'：地面推车直线平滑滚动（smoothstep 缓动、无抛物线抬升、无缩放）；缺省为原 ease-out + 弧线。 */
  readonly motionStyle?: 'roll';
  /** Grounded transfers stay interleaved with actors, furniture and door leaves. */
  readonly depthRenderer?: SceneRenderer;
  /** Arrival callback from the scene clock, independent of visual playback. */
  readonly onComplete: () => void;
  readonly onCancel?: () => void;
}

export interface ActiveMotionHandle {
  readonly itemKey: string;
  readonly token: number;
  cancel: () => void;
}

interface ActiveTravel {
  readonly opts: ItemMotionOptions;
  readonly startedMs: number;
  readonly durationMs: number;
  readonly sampler: ReturnType<typeof createItemTravelSampler>;
  readonly handle: ActiveMotionHandle;
  proxy: SVGGElement | null;
  renderedTransform: string;
}

function proxyTransform(
  opts: ItemMotionOptions,
  sample: { readonly x: number; readonly yLift: number; readonly scale: number },
  node: SVGGElement,
): string {
  const x = opts.from.x + (opts.to.x - opts.from.x) * sample.x;
  const y = opts.from.y + (opts.to.y - opts.from.y) * sample.x - sample.yLift;
  opts.depthRenderer?.updatePartDepth(node, y);
  return `translate(${x.toFixed(1)} ${y.toFixed(1)}) scale(${sample.scale.toFixed(3)})`;
}

export class ItemMotionController {
  private fxLayer: SVGGElement | null = null;
  private readonly active = new Map<string, ActiveTravel>();
  private clockMs = 0;
  private preview: SVGGElement | null = null;
  private previewOwnerSvg: SVGSVGElement | null = null;
  private pixiIntegration: {
    readonly preview: (artworkSvg: string | null, point: Vec2 | null) => void;
    readonly hitsDrop: (owner: Element, point: { clientX: number; clientY: number }) => boolean;
  } | null = null;

  constructor(
    private readonly scope: SceneScope,
    private readonly guard: InFlightItemGuard,
    clock: SceneEffectClock,
  ) {
    scope.own(clock.onTick((dtMs) => this.advance(dtMs)));
    scope.own(clock.onCommit(() => this.paint()));
    scope.own(() => {
      this.cancelAll();
      this.fxLayer = null;
    });
  }

  attachFxLayer(fxLayer: SVGGElement | null): void {
    if (fxLayer === this.fxLayer) return;
    this.clearPreview();
    this.fxLayer = fxLayer;
    for (const entry of this.active.values()) {
      if (fxLayer) this.attachProxy(entry);
      else entry.proxy?.remove();
    }
  }

  /** 76 号单轨：绑定 GPU drag-preview 预览与纯数学投放命中（未绑定的测试环境保持原 DOM 逻辑不变） */
  setPixiIntegration(integration: {
    readonly preview: (artworkSvg: string | null, point: Vec2 | null) => void;
    readonly hitsDrop: (owner: Element, point: { clientX: number; clientY: number }) => boolean;
  } | null): void {
    this.pixiIntegration = integration;
    if (!integration) this.clearPreview();
  }

  /** A held item is a disposable FX proxy, never an inventory transfer or a new clock. */
  beginPreview(artworkSvg: string, point: Vec2): boolean {
    this.clearPreview();
    if (!this.scope.active || !this.fxLayer?.isConnected) return false;
    const node = document.createElementNS(SVG_NS, 'g');
    node.setAttribute('data-item-preview', '');
    node.setAttribute('aria-hidden', 'true');
    node.setAttribute('pointer-events', 'none');
    node.setAttribute('opacity', '.88');
    node.innerHTML = artworkSvg;
    const gpu = this.pixiIntegration;
    if (gpu) {
      // 保留极薄透明 DOM 代理节点承载 data-* / E2E 断言（display:none 让 Pixi nodeView 立即跳过且零纹理重烘），真实预览走 GPU drag-preview 矩阵
      node.style.display = 'none';
    }
    this.fxLayer.append(node);
    this.previewOwnerSvg = this.fxLayer.ownerSVGElement;
    this.previewOwnerSvg?.setAttribute('data-dragging-item', '');
    this.preview = node;
    this.movePreview(point);
    return true;
  }

  movePreview(point: Vec2): void {
    if (this.pixiIntegration && this.preview) {
      this.pixiIntegration.preview(null, point);
      return;
    }
    this.preview?.setAttribute('transform', `translate(${point.x.toFixed(1)} ${point.y.toFixed(1)})`);
  }

  /** Browser hit testing accounts for overlay panels, other instances, foreground occlusion and room clips. */
  hitsDropSurface(owner: Element, point: Pick<PointerEvent, 'clientX' | 'clientY'>): boolean {
    if (!this.preview?.isConnected || !owner.isConnected) return false;
    if (this.pixiIntegration) return this.pixiIntegration.hitsDrop(owner, point);
    // 2.5D 深度层里同伴/店员的身体热区会短暂压在自家车斗上方，不应拦截投放；
    // 弹窗、按钮、墙体与货架设施等其它遮挡仍按原顺序拦截，且只认 owner 内不小于 48px 的投放面。
    for (const el of document.elementsFromPoint(point.clientX, point.clientY)) {
      if (!owner.contains(el) && (el.closest('[data-entity]') || el.closest('[data-npc-id]'))) continue;
      const target = el.closest('[data-item-drop]');
      if (!target || !owner.contains(target)) return false;
      const rect = target.getBoundingClientRect();
      return rect.width >= 48 && rect.height >= 48;
    }
    return false;
  }

  clearPreview(): void {
    if (this.pixiIntegration) this.pixiIntegration.preview(null, null);
    if (!this.preview) return;
    this.preview.ownerSVGElement?.removeAttribute('data-dragging-item');
    this.preview.remove();
    this.preview = null;
  }

  isMoving(itemKey: string): boolean {
    return this.active.has(itemKey);
  }

  movingKeys(): ReadonlySet<string> {
    return new Set(this.active.keys());
  }

  play(opts: ItemMotionOptions): ActiveMotionHandle {
    const active = this.active.get(opts.itemKey);
    if (active?.opts.token === opts.token) return active.handle;
    this.cancelItem(opts.itemKey);

    // An arrival may legitimately start a new segment with the same token,
    // such as the continuation of a ball bounce. A live token is shared.
    const replacement = this.active.get(opts.itemKey);
    if (replacement?.opts.token === opts.token) return replacement.handle;
    if (!this.scope.active || replacement || !this.guard.acquire(opts.itemKey, opts.token)) {
      opts.onCancel?.();
      return { itemKey: opts.itemKey, token: opts.token, cancel: () => undefined };
    }

    const animated = motionOn();
    const durationMs = animated ? Math.max(80, Number.isFinite(opts.durationMs) ? opts.durationMs : 80) : 45;
    const travel: ActiveTravel = {
      opts, startedMs: this.clockMs, durationMs,
      sampler: createItemTravelSampler(durationMs, { arcHeight: opts.arcHeight, motionStyle: opts.motionStyle }),
      handle: { itemKey: opts.itemKey, token: opts.token, cancel: () => this.finish(travel, false) },
      proxy: null, renderedTransform: '',
    };
    this.active.set(opts.itemKey, travel);
    this.attachProxy(travel);
    return travel.handle;
  }

  cancelItem(itemKey: string): void {
    const travel = this.active.get(itemKey);
    if (travel) this.finish(travel, false);
  }

  cancelAll(): void {
    this.clearPreview();
    for (const entry of [...this.active.values()]) this.finish(entry, false);
  }

  private attachProxy(entry: ActiveTravel): void {
    const layer = entry.opts.depthRenderer ? entry.opts.depthRenderer.getLayer('y-sorted') : this.fxLayer;
    if (!layer) return;
    if (!entry.proxy) {
      const node = document.createElementNS(SVG_NS, 'g');
      node.setAttribute('class', 'scene-item-motion-proxy');
      node.setAttribute('data-motion-item', entry.opts.itemKey);
      node.setAttribute('pointer-events', 'none');
      node.setAttribute('aria-hidden', 'true');
      node.innerHTML = entry.opts.artworkSvg;
      entry.proxy = node;
    }
    if (entry.proxy.parentNode !== layer) layer.appendChild(entry.proxy);
    this.paintTravel(entry, motionOn());
  }

  private advance(dtMs: number): void {
    if (!Number.isFinite(dtMs) || dtMs <= 0) return;
    this.clockMs += dtMs;
    for (const entry of this.active.values()) {
      if (this.clockMs - entry.startedMs >= entry.durationMs) this.finish(entry, true);
    }
  }

  private paintTravel(entry: ActiveTravel, animated: boolean): void {
    const proxy = entry.proxy;
    if (!proxy || !this.fxLayer) return;
    const elapsed = this.clockMs - entry.startedMs;
    const curve = entry.sampler.sample(elapsed, animated);
    const transform = proxyTransform(entry.opts, curve, proxy);
    if (entry.renderedTransform !== transform) {
      entry.renderedTransform = transform;
      proxy.setAttribute('transform', transform);
    }
    if (animated && entry.sampler.usesGsap) {
      if (!proxy.hasAttribute('data-motion-gsap')) proxy.setAttribute('data-motion-gsap', 'true');
    } else if (proxy.hasAttribute('data-motion-gsap')) {
      proxy.removeAttribute('data-motion-gsap');
    }
  }

  private paint(): void {
    if (!this.fxLayer || this.active.size === 0) return;
    const animated = motionOn();
    for (const entry of this.active.values()) this.paintTravel(entry, animated);
  }

  private finish(entry: ActiveTravel, arrived: boolean): void {
    const { opts } = entry;
    if (this.active.get(opts.itemKey) !== entry) return;
    this.active.delete(opts.itemKey);
    entry.sampler.dispose();
    entry.proxy?.remove();
    this.guard.release(opts.itemKey, opts.token);
    if (arrived) opts.onComplete();
    else opts.onCancel?.();
  }
}
