/**
 * 50 号 §9：户外的雨、雪、雾（DOM 池）。预算和曲线在 core/scene/weatherFx.ts，这里只管画。
 *
 * - 一张和场景画布同样大、同一个 viewBox 的透明 SVG 盖在画布上面（HUD 之下，不接收点击）；
 *   镜头移动时只改一层 translate，粒子按视口坐标铺满，不会因为镜头动了就整片重排；
 * - 下落、飘动全是 CSS 动画：这里不跑自己的 requestAnimationFrame，也不给每颗粒子设定时器；
 *   天气（预算）变了才增减节点、改组上的两个变量（下落时长、透明度），过渡 3 秒淡入淡出；
 * - 小屋用 clipPath 只让雨雪落在院子里；小镇不裁。窗外的雨雪另有自己的一套（roomScene 的窗）；
 * - 位置来自固定的种子：同一个场景每次画出来粒子都在同样的地方；节点只增不减，池有上限。
 */
import type { WeatherFxPlan } from '../../../core/scene/weather/weatherFx';
import { svgUid } from '../../../renderers/uid';
import { setAttrIfChanged } from '../rendering/sceneRenderer';

const SVG_NS = 'http://www.w3.org/2000/svg';
export const WEATHER_RAIN_MAX = 160;
export const WEATHER_SNOW_MAX = 120;
/** 预算里的「逻辑像素」按这个比例换成世界单位（iPad Air 11 横屏的小屋画面约 2px = 1 世界单位） */
const UNIT_PER_PX = 0.5;
/** 粒子从画面上方这么多开始，落到画面下方这么多（世界单位） */
const MARGIN_TOP = 30 * UNIT_PER_PX;
const MARGIN_BOTTOM = 60 * UNIT_PER_PX;
/** 雪花左右飘动的幅度（世界单位） */
const SNOW_SWAY = 7 * UNIT_PER_PX;
/** 雨的倾角：横向漂移 = 下落距离 × 0.22（约 12°） */
const RAIN_DRIFT = 0.22;

const rnd = (seed: number): number => {
  const x = Math.sin(seed * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
};
const make = <T extends SVGElement>(tag: string, attrs: Record<string, string> = {}): T => {
  const node = document.createElementNS(SVG_NS, tag) as T;
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
};
const num = (v: number): string => v.toFixed(1);

export interface WeatherClip {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** 76 号：GPU 环境雨雪强度（0..1 归一化发射率，由 PixiFxLayer.setAmbient 消费） */
export interface WeatherAmbientRates {
  readonly rain?: number;
  readonly snow?: number;
}

export class WeatherLayer {
  readonly el: SVGSVGElement;
  private readonly uid = svgUid();
  private readonly clipRect: SVGRectElement;
  private readonly fogBand: SVGRectElement;
  private readonly morningBand: SVGRectElement;
  /** 全屏时整层跟随镜头；有世界裁切区时只有雨雪跟随，雾和裁切区固定。 */
  private readonly followGroup: SVGGElement;
  private readonly particleGroup: SVGGElement;
  private following?: SVGGElement;
  private clip?: WeatherClip;
  private readonly rainGroup: SVGGElement;
  private readonly snowGroup: SVGGElement;
  private readonly fogGroup: SVGGElement;
  private readonly morningGroup: SVGGElement;
  private readonly drops: SVGLineElement[] = [];
  private readonly flakes: SVGCircleElement[] = [];
  private rainOn = 0;
  private snowOn = 0;
  private rainSize = 0;
  private snowSize = 0;
  private rainSpeed = 240;
  private snowSpeed = 40;
  private viewW = 580;
  private viewH = 360;
  private fallHeight = NaN;
  private planKey = '';
  private ambientSink?: (rates: WeatherAmbientRates) => void;
  private lastAmbient: WeatherAmbientRates = {};

  constructor(parent: HTMLElement, private readonly seed = 1, cls = 'weather-layer') {
    const clipId = `wlClip_${this.uid}`;
    const fogId = `wlFog_${this.uid}`;
    const clipOf = `url(#${clipId})`;
    const root = make<SVGSVGElement>('svg', { class: cls, 'aria-hidden': 'true', focusable: 'false', preserveAspectRatio: 'xMidYMid meet' });
    const defs = make<SVGDefsElement>('defs');
    const clip = make<SVGClipPathElement>('clipPath', { id: clipId });
    this.clipRect = make<SVGRectElement>('rect', { x: '0', y: '0', width: '100%', height: '100%' });
    clip.appendChild(this.clipRect);
    const grad = make<SVGLinearGradientElement>('linearGradient', { id: fogId, x1: '0', y1: '0', x2: '0', y2: '1' });
    for (const [offset, opacity] of [['0%', '0'], ['55%', '0.65'], ['100%', '1']] as const) {
      grad.appendChild(make<SVGStopElement>('stop', { offset, 'stop-color': '#F1F5F9', 'stop-opacity': opacity }));
    }
    defs.append(clip, grad);
    const fogFill = `url(#${fogId})`;
    this.fogBand = make<SVGRectElement>('rect', { class: 'wl-fog-band', fill: fogFill });
    this.morningBand = make<SVGRectElement>('rect', { class: 'wl-fog-band', fill: fogFill });
    this.fogGroup = make<SVGGElement>('g', { class: 'wl-fog', 'clip-path': clipOf });
    this.morningGroup = make<SVGGElement>('g', { class: 'wl-morning', 'clip-path': clipOf });
    this.fogGroup.appendChild(this.fogBand);
    this.morningGroup.appendChild(this.morningBand);
    this.rainGroup = make<SVGGElement>('g', { class: 'wl-rain' });
    this.snowGroup = make<SVGGElement>('g', { class: 'wl-snow' });
    this.particleGroup = make<SVGGElement>('g', { class: 'wl-particles' });
    this.particleGroup.append(this.rainGroup, this.snowGroup);
    const precip = make<SVGGElement>('g', { class: 'wl-precip', 'clip-path': clipOf });
    precip.appendChild(this.particleGroup);
    this.followGroup = make<SVGGElement>('g', { class: 'wl-follow' });
    this.followGroup.append(this.fogGroup, this.morningGroup, precip);
    root.append(defs, this.followGroup);
    root.style.setProperty('--wl-top', `${MARGIN_TOP.toFixed(1)}px`);
    root.style.setProperty('--wl-sway', `${SNOW_SWAY.toFixed(1)}px`);
    this.el = root;
    parent.appendChild(root);
  }

  /**
   * 76 号：绑定 GPU 环境粒子汇（PixiFxLayer.setAmbient）后，雨雪改由 Pixi GPU 对象池在世界坐标绘制，
   * DOM 层不再创建/动画任何雨滴雪花节点，也不再铺浓雾洗灰；仅保留轻雾呼吸与 wl-follow 视口变换契约。
   */
  setAmbientSink(sink: ((rates: WeatherAmbientRates) => void) | null): void {
    this.ambientSink = sink ?? undefined;
    this.particleGroup.style.display = this.ambientSink ? 'none' : '';
    if (this.ambientSink) {
      for (const line of this.drops) line.parentElement?.remove();
      for (const dot of this.flakes) (dot.parentNode?.parentElement as SVGGElement | null)?.remove();
      this.drops.length = 0;
      this.flakes.length = 0;
      this.rainOn = 0;
      this.snowOn = 0;
    }
    this.ambientSink?.(this.lastAmbient);
  }

  /** 这一帧画面上有多少颗粒子（显示中的雨滴 + 雪花） */
  get particleCount(): number {
    return this.rainOn + this.snowOn;
  }

  /** 和画布保持同一个 viewBox；clip = 只在这个世界坐标范围里下雨雪雾，null = 整个画面 */
  setViewport(x: number, y: number, w: number, h: number, clip?: WeatherClip | null): void {
    // 只是镜头平移（x / y 变）只改一层 translate，不重排粒子；画面大小变了（缩放、转屏）才按同样的种子重新铺一遍
    const resized = w !== this.viewW || h !== this.viewH;
    this.viewW = w;
    this.viewH = h;
    const dx = num(x), dy = num(y);
    setAttrIfChanged(this.el, 'viewBox', `${dx} ${dy} ${num(w)} ${num(h)}`);
    const following = clip ? this.particleGroup : this.followGroup;
    if (following !== this.following) {
      this.following?.removeAttribute('transform');
      this.following = following;
    }
    setAttrIfChanged(following, 'transform', `translate(${dx} ${dy})`);
    // 全屏的雾与裁切框共享视口局部坐标，不随每一步平移重建 clipPath。
    if (clip) this.setClip(clip.x, clip.y, clip.w, clip.h);
    else this.setClip(0, 0, w, h);
    if (this.fallHeight !== h) this.setFall(this.rainSpeed, this.snowSpeed);
    if (resized && this.planKey) {
      this.setRain(this.rainOn, this.rainSize);
      this.setSnow(this.snowOn, this.snowSize);
    }
  }

  private setClip(x: number, y: number, w: number, h: number): void {
    const old = this.clip;
    if (old && old.x === x && old.y === y && old.w === w && old.h === h) return;
    this.clip = { x, y, w, h };
    for (const rect of [this.clipRect, this.fogBand, this.morningBand]) {
      const morning = rect === this.morningBand;
      setAttrIfChanged(rect, 'x', num(x));
      setAttrIfChanged(rect, 'y', num(morning ? y + h * 0.32 : y));
      setAttrIfChanged(rect, 'width', num(w));
      setAttrIfChanged(rect, 'height', num(morning ? h * 0.68 : h));
    }
  }

  /** 首次视口可能正好等于默认尺寸，天气计划也可能先于视口到达。 */
  private setFall(rainSpeed: number, snowSpeed: number): void {
    const resized = this.fallHeight !== this.viewH;
    const fallY = this.viewH + MARGIN_TOP + MARGIN_BOTTOM;
    if (resized) {
      this.fallHeight = this.viewH;
      this.el.style.setProperty('--wl-fall-y', `${fallY.toFixed(1)}px`);
      this.rainGroup.style.setProperty('--wl-drift', `${(-fallY * RAIN_DRIFT).toFixed(1)}px`);
    }
    if (resized || this.rainSpeed !== rainSpeed) {
      this.rainSpeed = rainSpeed;
      this.rainGroup.style.setProperty('--wl-speed', `${(fallY / (rainSpeed * UNIT_PER_PX)).toFixed(3)}s`);
    }
    if (resized || this.snowSpeed !== snowSpeed) {
      this.snowSpeed = snowSpeed;
      this.snowGroup.style.setProperty('--wl-speed', `${(fallY / (snowSpeed * UNIT_PER_PX)).toFixed(2)}s`);
    }
  }

  /** 按计划增减粒子、改雾的浓淡（计划没变就什么都不做） */
  setPlan(plan: WeatherFxPlan): void {
    if (plan.key === this.planKey) return;
    this.planKey = plan.key;
    this.el.dataset.weather = plan.rain && plan.snow ? 'sleet' : plan.rain ? 'rain' : plan.snow ? 'snow' : plan.fog > 0 || plan.morningFog > 0 ? 'fog' : 'clear';
    this.el.dataset.particles = String(plan.particles);
    this.setFall(plan.rain?.speed ?? 240, plan.snow?.speed ?? 40);
    // 雨（GPU 模式下计算与 PixiFxLayer 存活时长匹配的发射率：rain*110/s * 1.2s = count，snow*32/s * 7s = count）
    const rain = plan.rain;
    this.rainGroup.style.setProperty('--wl-opacity', String(rain?.opacity ?? 0));
    this.rainGroup.classList.toggle('is-on', Boolean(rain));
    // 雪
    const snow = plan.snow;
    this.snowGroup.style.setProperty('--wl-opacity', String(snow?.opacity ?? 0));
    this.snowGroup.classList.toggle('is-on', Boolean(snow));
    if (this.ambientSink) {
      this.lastAmbient = {
        rain: rain ? Math.min(1.4, (rain.count / 132) * (0.85 + (rain.size ?? 12) * 0.012)) : 0,
        snow: snow ? Math.min(1.5, snow.count / 224) : 0,
      };
      this.ambientSink(this.lastAmbient);
      this.fogGroup.style.opacity = (plan.fog * 0.28).toFixed(3);
      this.morningGroup.style.opacity = (plan.morningFog * 0.24).toFixed(3);
      this.el.classList.toggle('is-foggy', plan.fog > 0 || plan.morningFog > 0);
      return;
    }
    this.lastAmbient = {};
    this.setRain(rain?.count ?? 0, rain?.size ?? 0);
    this.setSnow(snow?.count ?? 0, snow?.size ?? 0);
    // 雾：透明度直接写在组上，CSS 给 3 秒过渡
    this.fogGroup.style.opacity = plan.fog.toFixed(3);
    this.morningGroup.style.opacity = plan.morningFog.toFixed(3);
    this.el.classList.toggle('is-foggy', plan.fog > 0 || plan.morningFog > 0);
  }

  private setRain(count: number, size: number): void {
    // 雨是斜着落的：横向铺得比画面宽一点，右上角才不会空
    const spanX = this.viewW + (this.viewH + MARGIN_TOP + MARGIN_BOTTOM) * RAIN_DRIFT;
    while (this.drops.length < count && this.drops.length < WEATHER_RAIN_MAX) {
      const i = this.drops.length;
      const pos = make<SVGGElement>('g', { class: 'wl-pos' });
      const line = make<SVGLineElement>('line', { class: 'wl-drop wl-fall', stroke: '#DCEFFC', 'stroke-width': '1.6', 'stroke-linecap': 'round' });
      line.style.setProperty('--wl-k', (0.85 + rnd(this.seed * 977 + i * 3 + 1) * 0.3).toFixed(3));
      line.style.setProperty('--wl-phase', rnd(this.seed * 613 + i * 3 + 2).toFixed(4));
      pos.appendChild(line);
      this.rainGroup.appendChild(pos);
      this.drops.push(line);
    }
    for (const [i, line] of this.drops.entries()) {
      const on = i < count;
      const pos = line.parentNode as SVGGElement;
      pos.style.display = on ? '' : 'none';
      if (!on) continue;
      pos.setAttribute('transform', `translate(${num(rnd(this.seed * 131 + i * 5 + 3) * spanX)} 0)`);
      line.setAttribute('x1', '0');
      line.setAttribute('y1', '0');
      line.setAttribute('x2', (-size * UNIT_PER_PX * RAIN_DRIFT).toFixed(2));
      line.setAttribute('y2', (size * UNIT_PER_PX).toFixed(2));
    }
    this.rainOn = Math.min(count, this.drops.length);
    this.rainSize = size;
  }

  private setSnow(count: number, size: number): void {
    while (this.flakes.length < count && this.flakes.length < WEATHER_SNOW_MAX) {
      const i = this.flakes.length;
      const pos = make<SVGGElement>('g', { class: 'wl-pos' });
      const fall = make<SVGGElement>('g', { class: 'wl-fall wl-sway' });
      const dot = make<SVGCircleElement>('circle', { class: 'wl-flake', fill: '#FFFFFF', cx: '0', cy: '0' });
      fall.style.setProperty('--wl-k', (0.8 + rnd(this.seed * 977 + i * 3 + 11) * 0.45).toFixed(3));
      fall.style.setProperty('--wl-phase', rnd(this.seed * 613 + i * 3 + 12).toFixed(4));
      fall.appendChild(dot);
      pos.appendChild(fall);
      this.snowGroup.appendChild(pos);
      this.flakes.push(dot);
    }
    for (const [i, dot] of this.flakes.entries()) {
      const on = i < count;
      const pos = dot.parentNode!.parentNode as SVGGElement;
      pos.style.display = on ? '' : 'none';
      if (!on) continue;
      pos.setAttribute('transform', `translate(${num(rnd(this.seed * 211 + i * 5 + 13) * this.viewW)} 0)`);
      const k = 0.7 + rnd(this.seed * 331 + i * 7 + 15) * 0.6;
      dot.setAttribute('r', (size * k * UNIT_PER_PX).toFixed(2));
      dot.setAttribute('opacity', (0.72 + rnd(this.seed * 389 + i * 7 + 16) * 0.28).toFixed(2));
    }
    this.snowOn = Math.min(count, this.flakes.length);
    this.snowSize = size;
  }

  dispose(): void {
    if (this.ambientSink) this.ambientSink({ rain: 0, snow: 0 });
    this.ambientSink = undefined;
    this.el.remove();
    this.drops.length = 0;
    this.flakes.length = 0;
    this.rainOn = 0;
    this.snowOn = 0;
    this.planKey = '';
  }
}
