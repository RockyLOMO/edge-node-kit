/**
 * 统一设计画布（DesignViewport 1180×820）与全屏控制器（FullscreenController，Doc 38 §2.1 & §2.2）。
 *
 * - iPad Air 11 横屏 CSS 逻辑设计基准 1180×820，PC 同画布等比居中渲染（柔和留边，不拉宽破坏设计）；
 * - 保留现有触控手机竖屏自动 90° 逻辑横屏能力（不新写 S10 专项分支）；
 * - 提供纯几何正/逆坐标变换（client ↔ design，往返误差 < 1 设计像素）供测试与所有场景命中共用；
 * - FullscreenController 严格在用户激活回调内调用 requestFullscreen，支持 Esc/退出同步与降级提示。
 */
import type { SceneScope } from '../scope';

export const DESIGN_CANVAS_W = 1180;
export const DESIGN_CANVAS_H = 820;

export interface DesignViewportMetrics {
  readonly designW: number;
  readonly designH: number;
  readonly availW: number;
  readonly availH: number;
  readonly scale: number;
  readonly renderedW: number;
  readonly renderedH: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly vpOffsetLeft: number;
  readonly vpOffsetTop: number;
  readonly rotated90: boolean;
}

/**
 * 纯几何：在可用可视区域（availW × availH）中等比居中适配 1180×820 设计画布。
 * - PC 宽窗自动等比缩放居中，四周留柔和底边，避免 PC 比 iPad 看到更多地图或字号错位；
 * - 小视口按比例缩放保持完整可见，不裁剪核心控件。
 */
export function computeDesignViewport(
  availW: number,
  availH: number,
  opts?: {
    designW?: number;
    designH?: number;
    vpOffsetLeft?: number;
    vpOffsetTop?: number;
    rotated90?: boolean;
  },
): DesignViewportMetrics {
  const designW = opts?.designW ?? DESIGN_CANVAS_W;
  const designH = opts?.designH ?? DESIGN_CANVAS_H;
  const rotated90 = Boolean(opts?.rotated90);
  const w = Math.max(1, Number.isFinite(availW) ? availW : designW);
  const h = Math.max(1, Number.isFinite(availH) ? availH : designH);
  const effW = rotated90 ? h : w;
  const effH = rotated90 ? w : h;

  const scale = Math.min(effW / designW, effH / designH);
  const renderedW = designW * scale;
  const renderedH = designH * scale;
  const offsetX = (effW - renderedW) * 0.5;
  const offsetY = (effH - renderedH) * 0.5;

  return {
    designW,
    designH,
    availW: w,
    availH: h,
    scale,
    renderedW,
    renderedH,
    offsetX,
    offsetY,
    vpOffsetLeft: opts?.vpOffsetLeft ?? 0,
    vpOffsetTop: opts?.vpOffsetTop ?? 0,
    rotated90,
  };
}

/** 物理屏幕 client 坐标 → 1180×820 设计画布坐标（支持 letterbox、visualViewport 偏移与 90° 逻辑旋转） */
export function clientToDesignPoint(
  clientX: number,
  clientY: number,
  m: DesignViewportMetrics,
): { x: number; y: number } {
  const vx = clientX - m.vpOffsetLeft;
  const vy = clientY - m.vpOffsetTop;
  const lx = m.rotated90 ? vy : vx;
  const ly = m.rotated90 ? m.availW - vx : vy;
  const inv = m.scale > 0 ? 1 / m.scale : 1;
  return {
    x: (lx - m.offsetX) * inv,
    y: (ly - m.offsetY) * inv,
  };
}

/** 1180×820 设计画布坐标 → 物理屏幕 client 坐标（往返误差 <= 0.01px） */
export function designToClientPoint(
  designX: number,
  designY: number,
  m: DesignViewportMetrics,
): { x: number; y: number } {
  const lx = m.offsetX + designX * m.scale;
  const ly = m.offsetY + designY * m.scale;
  if (m.rotated90) {
    return {
      x: m.vpOffsetLeft + (m.availW - ly),
      y: m.vpOffsetTop + lx,
    };
  }
  return {
    x: m.vpOffsetLeft + lx,
    y: m.vpOffsetTop + ly,
  };
}

const FULLSCREEN_PREF_KEY = 'xw_fullscreen_pref_v1';

export interface FullscreenStatus {
  readonly supported: boolean;
  readonly active: boolean;
  readonly userOptedOutSession: boolean;
  readonly preferred: boolean;
}

/**
 * 全屏控制器（§2.2）：
 * - 仅在用户激活回调内尝试 requestFullscreen；
 * - 用户按 Esc 或点击图标退出后，本会话绝不自动抢回全屏；
 * - iPad Safari / WebView 不支持时返回友好双语提示，不抛出未捕获异常。
 */
export class FullscreenController {
  private userOptedOutSession = false;
  private preferred = false;
  private readonly listeners = new Set<(st: FullscreenStatus) => void>();

  constructor() {
    try {
      this.preferred = window.localStorage.getItem(FULLSCREEN_PREF_KEY) === '1';
    } catch {
      this.preferred = false;
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('fullscreenchange', this.onFullscreenChange);
    }
  }

  private onFullscreenChange = (): void => {
    if (!this.isActive() && this.preferred) {
      this.userOptedOutSession = true;
    }
    this.emit();
  };

  isSupported(): boolean {
    if (typeof document === 'undefined') return false;
    const doc = document as Document & { webkitFullscreenEnabled?: boolean };
    const el = document.documentElement as HTMLElement & { webkitRequestFullscreen?: () => Promise<void> };
    return Boolean(
      (doc.fullscreenEnabled || doc.webkitFullscreenEnabled) &&
        (typeof el.requestFullscreen === 'function' || typeof el.webkitRequestFullscreen === 'function'),
    );
  }

  isActive(): boolean {
    if (typeof document === 'undefined') return false;
    const doc = document as Document & { webkitFullscreenElement?: Element | null };
    return Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
  }

  status(): FullscreenStatus {
    return {
      supported: this.isSupported(),
      active: this.isActive(),
      userOptedOutSession: this.userOptedOutSession,
      preferred: this.preferred,
    };
  }

  subscribe(fn: (st: FullscreenStatus) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    const st = this.status();
    for (const fn of [...this.listeners]) fn(st);
  }

  private savePref(on: boolean): void {
    this.preferred = on;
    try {
      window.localStorage.setItem(FULLSCREEN_PREF_KEY, on ? '1' : '0');
    } catch {
      /* ignore */
    }
  }

  async toggle(): Promise<{ ok: boolean; active: boolean; messageEn?: string; messageZh?: string }> {
    if (!this.isSupported()) {
      return {
        ok: false,
        active: false,
        messageEn: 'Fullscreen is not supported here. Tip: Add to Home Screen for full view!',
        messageZh: '当前浏览器不支持网页全屏，可正常等比游玩（iPad 可添加到主屏幕体验全屏）！',
      };
    }
    if (this.isActive()) {
      this.userOptedOutSession = true;
      this.savePref(false);
      try {
        const doc = document as Document & { webkitExitFullscreen?: () => Promise<void> };
        if (typeof doc.exitFullscreen === 'function') await doc.exitFullscreen();
        else if (typeof doc.webkitExitFullscreen === 'function') await doc.webkitExitFullscreen();
      } catch {
        /* ignore */
      }
      this.emit();
      return { ok: true, active: this.isActive() };
    }
    this.userOptedOutSession = false;
    this.savePref(true);
    try {
      const el = document.documentElement as HTMLElement & { webkitRequestFullscreen?: () => Promise<void> };
      if (typeof el.requestFullscreen === 'function') await el.requestFullscreen();
      else if (typeof el.webkitRequestFullscreen === 'function') await el.webkitRequestFullscreen();
      this.emit();
      return { ok: true, active: this.isActive() };
    } catch {
      this.emit();
      return {
        ok: false,
        active: false,
        messageEn: 'Browser declined fullscreen. You can still play comfortably!',
        messageZh: '浏览器暂时拦截了全屏请求，可继续正常游玩！',
      };
    }
  }

  /** 若偏好开启且本会话用户未主动退出，在首次明确用户点击时温和尝试一次全屏 */
  tryEnterOnUserGesture(): void {
    if (!this.preferred || this.userOptedOutSession || this.isActive() || !this.isSupported()) return;
    const el = document.documentElement as HTMLElement & { webkitRequestFullscreen?: () => Promise<void> };
    const p =
      typeof el.requestFullscreen === 'function'
        ? el.requestFullscreen()
        : typeof el.webkitRequestFullscreen === 'function'
          ? el.webkitRequestFullscreen()
          : null;
    if (p && typeof p.catch === 'function') p.catch(() => undefined);
  }
}

export const fullscreenController = new FullscreenController();

/**
 * 在根文档上持续同步 DesignViewport CSS 自定义属性（--design-scale / --design-w / --design-h），
 * 供沉浸地图与同画布弹窗在 iPad 1180×820 与 PC 宽窗下保持同一等比逻辑尺度。
 */
export function bindDesignViewportVars(scope: SceneScope): () => DesignViewportMetrics {
  const apply = (): DesignViewportMetrics => {
    const vv = window.visualViewport;
    const availW = vv?.width || window.innerWidth || DESIGN_CANVAS_W;
    const availH = vv?.height || window.innerHeight || DESIGN_CANVAS_H;
    const m = computeDesignViewport(availW, availH, {
      vpOffsetLeft: vv?.offsetLeft || 0,
      vpOffsetTop: vv?.offsetTop || 0,
      rotated90: document.documentElement.dataset.homeLandscape === 'rotated',
    });
    const doc = document.documentElement;
    doc.style.setProperty('--design-w', `${m.designW}px`);
    doc.style.setProperty('--design-h', `${m.designH}px`);
    doc.style.setProperty('--design-scale', m.scale.toFixed(4));
    doc.style.setProperty('--design-offset-x', `${Math.round(m.offsetX)}px`);
    doc.style.setProperty('--design-offset-y', `${Math.round(m.offsetY)}px`);
    return m;
  };
  let latest = apply();
  const onUpdate = () => {
    latest = apply();
  };
  scope.listen(window, 'resize', onUpdate, { passive: true });
  scope.listen(window, 'orientationchange', onUpdate, { passive: true });
  scope.listen(document, 'fullscreenchange', onUpdate, { passive: true });
  if (window.visualViewport) {
    const vv = window.visualViewport;
    vv.addEventListener('resize', onUpdate, { passive: true });
    scope.own(() => vv.removeEventListener('resize', onUpdate));
  }
  return () => latest;
}
