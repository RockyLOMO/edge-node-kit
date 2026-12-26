import type { CameraMetrics } from '../../interaction/sceneCamera';
import type { SceneRenderStatsCollector } from './renderDiagnostics';
import { setAttrIfChanged } from './sceneRenderer';

// Keep one eighth of the stage in reserve on each side. The clip follows the
// translated viewport, never the size of the world or its artwork.
const MARGIN = 1 / 8;
const SETTLE_COMMITS = 4;
type Stage = Pick<CameraMetrics, 'stageW' | 'stageH'>;
interface Projection {
  readonly viewBox: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Move an xMidYMid meet world within a clipped, fixed stage. The SVG's true
 * screen CTM, pointer targets and all of its children move together. A single
 * committed camera string drives both logical bounds and the buffered view.
 */
export class BufferedSvgLayer {
  private readonly saved: Pick<CSSStyleDeclaration, 'overflow' | 'clipPath' | 'willChange' | 'transform'>;
  private base?: Projection;
  private current?: Projection;
  private pending = '';
  private stageW = 0;
  private stageH = 0;
  private dx = 0;
  private dy = 0;
  private settle = 0;
  private active = true;
  private disposed = false;

  constructor(
    private readonly svg: SVGSVGElement,
    private readonly readStage: () => Stage,
    private readonly diagnostics?: SceneRenderStatsCollector,
  ) {
    const { overflow, clipPath, willChange, transform } = svg.style;
    this.saved = { overflow, clipPath, willChange, transform };
    // Leave the root CSS width and height untouched. Its parent clips the final
    // stage; this slightly larger clip bounds the SVG's own visual overflow.
    Object.assign(svg.style, {
      overflow: 'visible', clipPath: `inset(${-100 * MARGIN}%) border-box`, willChange: 'transform',
    });
  }

  project(viewBox: string): void {
    if (this.disposed || !viewBox) return;
    this.pending = viewBox;
    if (!this.active) return;
    const { stageW, stageH } = this.readStage();
    if (!(stageW > 0 && stageH > 0)) return;
    const resized = this.stageW !== stageW || this.stageH !== stageH;
    if (!resized && this.current?.viewBox === viewBox) return;
    const [x, y, width, height] = viewBox.split(' ').map(Number);
    if (!(width > 0 && height > 0) || !Number.isFinite(x + y + width + height)) return;
    this.stageW = stageW;
    this.stageH = stageH;
    this.current = { viewBox, x, y, width, height };
    setAttrIfChanged(this.svg, 'data-camera-rect', viewBox, this.diagnostics);
    const { base } = this;
    if (!base || resized || base.width !== width || base.height !== height) return this.rebase();

    const scale = Math.min(stageW / width, stageH / height);
    const dx = (base.x - x) * scale;
    const dy = (base.y - y) * scale;
    // Always keep a CSS pixel for subpixel sampling. Large jumps settle now.
    if (Math.abs(dx) >= stageW * MARGIN - 1 || Math.abs(dy) >= stageH * MARGIN - 1) return this.rebase();
    this.translate(dx, dy);
    // The current moving commit is followed by four unchanged scene commits.
    this.settle = dx || dy ? SETTLE_COMMITS + 1 : 0;
  }

  /** Called from the existing scene commit, also when no entity is dirty. */
  commit(): void {
    if (this.settle && --this.settle === 0) this.rebase();
  }

  private rebase(): void {
    this.settle = 0;
    if (!this.current) return;
    this.base = this.current;
    setAttrIfChanged(this.svg, 'viewBox', this.current.viewBox, this.diagnostics);
    this.translate(0, 0);
  }

  private translate(dx: number, dy: number): void {
    if (this.dx === dx && this.dy === dy) return;
    this.dx = dx;
    this.dy = dy;
    this.svg.style.transform = dx || dy ? `translate3d(${dx}px, ${dy}px, 0)` : this.saved.transform;
    this.diagnostics?.recordAttrWrite(true);
  }

  setPresentationActive(active: boolean): void {
    if (this.disposed || active === this.active) return;
    this.active = active;
    if (active) this.project(this.pending);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.rebase();
    this.svg.removeAttribute('data-camera-rect');
    Object.assign(this.svg.style, this.saved);
  }
}
