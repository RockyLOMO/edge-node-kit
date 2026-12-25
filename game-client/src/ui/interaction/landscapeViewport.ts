/**
 * 秘密小屋自动逻辑横屏与安全区控制器（仅在 `#/home` 启用）。
 *
 * 规则：
 * - 不依赖 User-Agent 判断机型，仅基于视口尺寸、触控能力与安全区；
 * - 视口宽 >= 高：自然横屏（0°）；
 * - 触控移动设备视口宽 < 高：根游戏舞台、HUD、弹窗与轻提示统一逻辑横屏（旋转 90°），
 *   用户转回横屏时自动恢复 0° 且不重挂载房间；
 * - 桌面非触控窄窗不强行旋转，保持紧凑布局；
 * - 提供纯几何与逆坐标变换函数，便于在 Node 下直接单测。
 */
import type { SceneScope } from '../scope';

export interface LogicalSafeInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface ViewportInput {
  viewportW: number;
  viewportH: number;
  isTouchDevice: boolean;
  isHomeScene: boolean;
  safeTop?: number;
  safeRight?: number;
  safeBottom?: number;
  safeLeft?: number;
}

export interface LandscapeViewportState {
  rotated: boolean;
  rotationDeg: 0 | 90;
  viewportW: number;
  viewportH: number;
  logicalW: number;
  logicalH: number;
  /** 紧凑横屏档（如 Galaxy S10 760×360 / 720×320 / 844×390） */
  compact: boolean;
  /** 桌面非触控竖屏窄窗 */
  desktopNarrow: boolean;
  safeInsets: LogicalSafeInsets;
}

const cleanNum = (v: number | undefined): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/**
 * 纯函数：根据物理可视视口与触控能力，计算逻辑横屏尺寸、旋转角与逻辑安全边距。
 */
export function computeLandscapeViewport(input: ViewportInput): LandscapeViewportState {
  const viewportW = Math.max(1, Math.round(cleanNum(input.viewportW) || 1));
  const viewportH = Math.max(1, Math.round(cleanNum(input.viewportH) || 1));
  const safeTop = cleanNum(input.safeTop);
  const safeRight = cleanNum(input.safeRight);
  const safeBottom = cleanNum(input.safeBottom);
  const safeLeft = cleanNum(input.safeLeft);

  const isPortrait = viewportH > viewportW;
  const shouldRotate = input.isHomeScene && isPortrait && input.isTouchDevice;
  const desktopNarrow = input.isHomeScene && isPortrait && !input.isTouchDevice;

  if (shouldRotate) {
    // 顺时针旋转 90°：物理顶部（刘海/挖孔）映射到逻辑右侧，物理底部（手势条）映射到逻辑左侧
    const logicalW = viewportH;
    const logicalH = viewportW;
    // 若浏览器未暴露挖孔/手势条 safe-area，在手机竖屏旋转下保留保守 10px 左右安全边距
    const minSidePad = logicalH <= 460 ? 10 : 6;
    const safeInsets: LogicalSafeInsets = {
      top: Math.round(safeLeft),
      right: Math.round(Math.max(safeTop, minSidePad)),
      bottom: Math.round(safeRight),
      left: Math.round(Math.max(safeBottom, minSidePad)),
    };
    return {
      rotated: true,
      rotationDeg: 90,
      viewportW,
      viewportH,
      logicalW,
      logicalH,
      compact: logicalH <= 460 || logicalW <= 860,
      desktopNarrow: false,
      safeInsets,
    };
  }

  const logicalW = viewportW;
  const logicalH = viewportH;
  const minSidePad = input.isTouchDevice && logicalH <= 460 ? 8 : 0;
  return {
    rotated: false,
    rotationDeg: 0,
    viewportW,
    viewportH,
    logicalW,
    logicalH,
    compact: logicalH <= 460 || logicalW <= 860,
    desktopNarrow,
    safeInsets: {
      top: Math.round(safeTop),
      right: Math.round(Math.max(safeRight, minSidePad)),
      bottom: Math.round(safeBottom),
      left: Math.round(Math.max(safeLeft, minSidePad)),
    },
  };
}

/**
 * 将物理视口坐标（clientX, clientY）转换为逻辑舞台坐标 [0..logicalW] × [0..logicalH]。
 * 顺时针 90° 居中旋转：x_logical = clientY，y_logical = viewportW - clientX。
 */
export function clientPointToLogical(
  clientX: number,
  clientY: number,
  state: Pick<LandscapeViewportState, 'rotationDeg' | 'viewportW' | 'viewportH' | 'logicalW' | 'logicalH'>,
  offsetLeft = 0,
  offsetTop = 0,
): { x: number; y: number } {
  const vx = clientX - offsetLeft;
  const vy = clientY - offsetTop;
  if (state.rotationDeg === 90) {
    return {
      x: vy,
      y: state.viewportW - vx,
    };
  }
  return { x: vx, y: vy };
}

/**
 * 逻辑舞台坐标 → 物理视口坐标（供单测往返验证）。
 */
export function logicalPointToClient(
  logicalX: number,
  logicalY: number,
  state: Pick<LandscapeViewportState, 'rotationDeg' | 'viewportW' | 'viewportH'>,
  offsetLeft = 0,
  offsetTop = 0,
): { x: number; y: number } {
  if (state.rotationDeg === 90) {
    return {
      x: offsetLeft + (state.viewportW - logicalY),
      y: offsetTop + logicalX,
    };
  }
  return {
    x: offsetLeft + logicalX,
    y: offsetTop + logicalY,
  };
}

/**
 * 物理指针位移向量 → 逻辑舞台位移向量（镜头拖拽、窗帘拖动、阈值计算统一走这里）。
 */
export function clientDeltaToLogical(
  dxClient: number,
  dyClient: number,
  rotationDeg: 0 | 90,
): { dx: number; dy: number } {
  if (rotationDeg === 90) {
    return { dx: dyClient || 0, dy: -dxClient || 0 };
  }
  return { dx: dxClient || 0, dy: dyClient || 0 };
}

export interface LandscapeViewportChangeMeta {
  orientationFlipped: boolean;
  sizeChanged: boolean;
}

export interface LandscapeViewportControllerOptions {
  scope: SceneScope;
  onChange?: (state: LandscapeViewportState, meta: LandscapeViewportChangeMeta) => void;
}

function detectTouchDevice(): boolean {
  if (typeof window === 'undefined') return false;
  const coarse = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  const anyCoarse = typeof window.matchMedia === 'function' && window.matchMedia('(any-pointer: coarse)').matches;
  const touchPoints = typeof navigator !== 'undefined' && (navigator.maxTouchPoints ?? 0) > 0;
  return coarse || anyCoarse || touchPoints;
}

function readVisualViewport(): { width: number; height: number; offsetLeft: number; offsetTop: number } {
  const vv = window.visualViewport;
  if (vv && vv.width > 0 && vv.height > 0) {
    return {
      width: vv.width,
      height: vv.height,
      offsetLeft: vv.offsetLeft || 0,
      offsetTop: vv.offsetTop || 0,
    };
  }
  return {
    width: window.innerWidth || document.documentElement.clientWidth || 1,
    height: window.innerHeight || document.documentElement.clientHeight || 1,
    offsetLeft: 0,
    offsetTop: 0,
  };
}

/**
 * DOM 控制器：在进入秘密小屋时接管自动逻辑横屏，并在退出时完整恢复文档状态。
 */
export class LandscapeViewportController {
  private state: LandscapeViewportState;
  private vpOffsetLeft = 0;
  private vpOffsetTop = 0;
  private scheduled = false;
  private lockedByUs = false;
  private probeEl: HTMLElement | null = null;
  private disposed = false;

  constructor(private readonly opts: LandscapeViewportControllerOptions) {
    this.probeEl = this.createSafeAreaProbe();
    this.state = this.computeCurrent();
    this.applyDom(this.state);

    const schedule = () => this.scheduleSync();
    opts.scope.listen(window, 'resize', schedule, { passive: true });
    opts.scope.listen(window, 'orientationchange', schedule, { passive: true });
    opts.scope.listen(document, 'fullscreenchange', schedule, { passive: true });
    if (window.visualViewport) {
      const vv = window.visualViewport;
      vv.addEventListener('resize', schedule, { passive: true });
      vv.addEventListener('scroll', schedule, { passive: true });
      opts.scope.own(() => {
        vv.removeEventListener('resize', schedule);
        vv.removeEventListener('scroll', schedule);
      });
    }
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(schedule);
      ro.observe(document.documentElement);
      opts.scope.own(() => ro.disconnect());
    }
    opts.scope.own(() => this.dispose());
  }

  get current(): LandscapeViewportState {
    return this.state;
  }

  clientToLogical(clientX: number, clientY: number): { x: number; y: number } {
    return clientPointToLogical(clientX, clientY, this.state, this.vpOffsetLeft, this.vpOffsetTop);
  }

  deltaToLogical(dxClient: number, dyClient: number): { dx: number; dy: number } {
    return clientDeltaToLogical(dxClient, dyClient, this.state.rotationDeg);
  }

  /** 仅在用户主动操作（如点全屏）时礼貌尝试系统横屏锁定；失败静默回退 CSS 逻辑横屏 */
  async tryLockLandscape(): Promise<boolean> {
    try {
      const ori = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
      if (ori && typeof ori.lock === 'function') {
        await ori.lock('landscape');
        this.lockedByUs = true;
        return true;
      }
    } catch {
      /* 浏览器不允许锁定时静默忽略 */
    }
    return false;
  }

  syncNow(): LandscapeViewportState {
    if (this.disposed) return this.state;
    const prev = this.state;
    const next = this.computeCurrent();
    const orientationFlipped = prev.rotated !== next.rotated;
    const sizeChanged =
      prev.logicalW !== next.logicalW ||
      prev.logicalH !== next.logicalH ||
      prev.compact !== next.compact ||
      prev.desktopNarrow !== next.desktopNarrow ||
      prev.safeInsets.top !== next.safeInsets.top ||
      prev.safeInsets.right !== next.safeInsets.right ||
      prev.safeInsets.bottom !== next.safeInsets.bottom ||
      prev.safeInsets.left !== next.safeInsets.left;

    this.state = next;
    this.applyDom(next);
    if (orientationFlipped || sizeChanged) {
      this.opts.onChange?.(next, { orientationFlipped, sizeChanged });
    }
    return next;
  }

  private scheduleSync(): void {
    if (this.scheduled || this.disposed) return;
    this.scheduled = true;
    requestAnimationFrame(() => {
      this.scheduled = false;
      this.syncNow();
    });
  }

  private createSafeAreaProbe(): HTMLElement | null {
    if (typeof document === 'undefined' || !document.body) return null;
    const el = document.createElement('div');
    el.setAttribute('aria-hidden', 'true');
    el.style.cssText =
      'position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none;' +
      'padding-top:env(safe-area-inset-top,0px);padding-right:env(safe-area-inset-right,0px);' +
      'padding-bottom:env(safe-area-inset-bottom,0px);padding-left:env(safe-area-inset-left,0px);';
    document.body.appendChild(el);
    return el;
  }

  private readSafeInsets(): { top: number; right: number; bottom: number; left: number } {
    if (!this.probeEl) return { top: 0, right: 0, bottom: 0, left: 0 };
    const st = getComputedStyle(this.probeEl);
    return {
      top: parseFloat(st.paddingTop) || 0,
      right: parseFloat(st.paddingRight) || 0,
      bottom: parseFloat(st.paddingBottom) || 0,
      left: parseFloat(st.paddingLeft) || 0,
    };
  }

  private computeCurrent(): LandscapeViewportState {
    const vv = readVisualViewport();
    this.vpOffsetLeft = vv.offsetLeft;
    this.vpOffsetTop = vv.offsetTop;
    const rawSafe = this.readSafeInsets();
    return computeLandscapeViewport({
      viewportW: vv.width,
      viewportH: vv.height,
      isTouchDevice: detectTouchDevice(),
      isHomeScene: true,
      safeTop: rawSafe.top,
      safeRight: rawSafe.right,
      safeBottom: rawSafe.bottom,
      safeLeft: rawSafe.left,
    });
  }

  private applyDom(s: LandscapeViewportState): void {
    const doc = document.documentElement;
    doc.dataset.immersiveScene = 'true';
    doc.dataset.homeLandscape = s.rotated ? 'rotated' : 'natural';
    doc.dataset.homeCompact = s.compact ? 'true' : 'false';
    doc.style.setProperty('--home-vp-w', `${s.viewportW}px`);
    doc.style.setProperty('--home-vp-h', `${s.viewportH}px`);
    doc.style.setProperty('--home-vp-left', `${Math.round(this.vpOffsetLeft)}px`);
    doc.style.setProperty('--home-vp-top', `${Math.round(this.vpOffsetTop)}px`);
    doc.style.setProperty('--home-logical-w', `${s.logicalW}px`);
    doc.style.setProperty('--home-logical-h', `${s.logicalH}px`);
    doc.style.setProperty('--home-logical-rot', `${s.rotationDeg}deg`);
    doc.style.setProperty('--home-safe-top', `${s.safeInsets.top}px`);
    doc.style.setProperty('--home-safe-right', `${s.safeInsets.right}px`);
    doc.style.setProperty('--home-safe-bottom', `${s.safeInsets.bottom}px`);
    doc.style.setProperty('--home-safe-left', `${s.safeInsets.left}px`);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.probeEl?.remove();
    this.probeEl = null;
    const doc = document.documentElement;
    delete doc.dataset.immersiveScene;
    delete doc.dataset.homeLandscape;
    delete doc.dataset.homeCompact;
    for (const prop of [
      '--home-vp-w',
      '--home-vp-h',
      '--home-vp-left',
      '--home-vp-top',
      '--home-logical-w',
      '--home-logical-h',
      '--home-logical-rot',
      '--home-safe-top',
      '--home-safe-right',
      '--home-safe-bottom',
      '--home-safe-left',
    ]) {
      doc.style.removeProperty(prop);
    }
    if (this.lockedByUs) {
      this.lockedByUs = false;
      try {
        screen.orientation?.unlock?.();
      } catch {
        /* ignore */
      }
    }
  }
}
