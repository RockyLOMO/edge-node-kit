import { windowProjection, type WindowCamera, type WindowLayout } from '../../../core/scene/transit/windowProjection';
import { svgUid } from '../../../renderers/uid';
import { SpatialGrid } from '../navigation/spatialGrid';
import { incrementalSortLayerChildren, setAttrIfChanged } from '../rendering/sceneRenderer';

export interface WindowLandmark {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly halfWidth: number;
  readonly priority?: number;
  /** Materialize only when the real world position enters the viewing strip. */
  readonly draw: () => SVGGElement;
}

export interface TransitWindowSource {
  readonly layout: WindowLayout;
  readonly world: SVGSVGElement;
  readonly ground: SVGGElement;
  readonly weather: SVGSVGElement;
  readonly landmarks: readonly WindowLandmark[];
}

/** Reference the mounted artwork, never its interactive, camera-culled entity wrapper. */
export function windowReference(source: Element): string {
  if (!source.id) source.id = 'window-art-' + svgUid();
  return '#' + source.id;
}

/** Share only scene materials. In particular a vehicle's headlight mode is not the time of day. */
export function syncWindowMaterials(
  world: Pick<CSSStyleDeclaration, 'length' | 'item' | 'getPropertyValue'>,
  cabin: Pick<CSSStyleDeclaration, 'getPropertyValue' | 'setProperty'>,
): void {
  for (let i = 0; i < world.length; ++i) {
    const name = world.item(i);
    if (!name.startsWith('--')) continue;
    const value = world.getPropertyValue(name);
    if (cabin.getPropertyValue(name) !== value) cabin.setProperty(name, value);
  }
}

/**
 * A second view of the same world, attached to the host tick. Translation moves two layers.
 * Only turning changes the local ground basis, landmark positions and depth ordering.
 */
export class TransitWindows {
  private readonly index = new SpatialGrid();
  private readonly catalog = new Map<string, number>();
  private readonly mounted = new Map<string, SVGGElement>();
  private readonly order = new WeakMap<Element, { sortY: number; priority?: number; order: number }>();
  private readonly candidates = new Set<string>();
  private readonly ground: SVGUseElement;
  private readonly objects: SVGGElement;
  private readonly weatherSlot: SVGGElement;
  private readonly observer: MutationObserver;
  private restoreWeather?: () => void;
  private lastX = NaN;
  private lastY = NaN;
  private lastHeading = NaN;

  constructor(svg: SVGSVGElement, private readonly source: TransitWindowSource) {
    this.ground = svg.querySelector<SVGUseElement>('[data-window-ground]')!;
    this.objects = svg.querySelector<SVGGElement>('[data-window-landmarks]')!;
    this.weatherSlot = svg.querySelector<SVGGElement>('[data-window-weather]')!;
    this.ground.setAttribute('href', windowReference(source.ground));
    for (const item of source.landmarks) {
      const { x, y, halfWidth: r } = item;
      this.catalog.set(item.id, this.catalog.size);
      // The billboard stays upright even when the vehicle turns through a right angle.
      this.index.insert(item.id, { minX: x - r, minY: y - r, maxX: x + r, maxY: y + r });
    }
    const sync = () => syncWindowMaterials(source.world.style, svg.style);
    sync();
    this.observer = new MutationObserver(sync);
    this.observer.observe(source.world, { attributes: true, attributeFilter: ['style'] });
  }

  /** Move the existing weather pool into the glass clip. Its host keeps the forecast and viewport. */
  setVisible(visible: boolean): void {
    const { weather } = this.source;
    if (!visible) {
      this.restoreWeather?.();
      this.restoreWeather = undefined;
      return;
    }
    if (this.restoreWeather || !weather.parentNode) return;
    const parent = weather.parentNode;
    const next = weather.nextSibling;
    const fit = weather.getAttribute('preserveAspectRatio');
    this.weatherSlot.appendChild(weather);
    weather.setAttribute('preserveAspectRatio', 'xMidYMid slice');
    this.restoreWeather = () => {
      if (weather.parentNode !== this.weatherSlot) return;
      setAttrIfChanged(weather, 'preserveAspectRatio', fit);
      parent.insertBefore(weather, next?.parentNode === parent ? next : null);
    };
  }

  project(camera: WindowCamera): void {
    const { x, y, heading } = camera;
    const turned = heading !== this.lastHeading;
    if (!turned && this.lastX === x && this.lastY === y) return;
    this.lastHeading = heading;
    this.lastX = x;
    this.lastY = y;
    const { layout } = this.source;
    const projection = windowProjection(camera, layout);
    const [a, b, c, d, e, f] = projection.matrix;
    this.objects.setAttribute('transform', `translate(${e} ${f})`);
    this.ground.setAttribute('transform', `matrix(${a} ${b} ${c} ${d} ${e} ${f})`);

    let sort = turned;
    this.candidates.clear();
    this.index.query(projection.bounds, this.candidates);
    for (const id of this.candidates) {
      const order = this.catalog.get(id)!;
      const item = this.source.landmarks[order];
      const point = projection.project(item.x, item.y, item.halfWidth);
      if (!point.visible) {
        this.candidates.delete(id);
        continue;
      }
      let node = this.mounted.get(id);
      if (!node) {
        node = item.draw();
        node.setAttribute('data-window-source', id);
        node.setAttribute('data-gpu-subpart', '');
        this.mounted.set(id, node);
        this.objects.append(node);
        sort = true;
      } else if (!turned) continue;
      const u = point.x - e;
      const v = point.y - f;
      node.setAttribute('transform', `translate(${u} ${v}) scale(${layout.scale})`);
      this.order.set(node, { sortY: v, priority: item.priority, order });
    }
    for (const [id, node] of this.mounted) {
      if (this.candidates.has(id)) continue;
      node.remove();
      this.mounted.delete(id);
    }
    if (sort) incrementalSortLayerChildren(this.objects, node => this.order.get(node)!);
  }

  dispose(): void {
    this.setVisible(false);
    this.observer.disconnect();
  }
}
