import { worldClock } from '../../../core/scene/clock/worldClock';
import type { EntityGeometryRegistry } from '../../../core/scene/entityRegistry';
import { svgUid } from '../../../renderers/uid';
import { svgGroup } from '../../dom';
import { createSceneOpacityPulse } from '../../motion/workbenchMotion';
import type { SceneRuntime } from '../sceneRuntime';
import { worldShapeMarkup } from '../rendering/worldShape';

export const ITEM_OUTLINE_COLOR = { press: '#0057FF', collision: '#FF00B8' } as const;
const OUTLINE_MS = 850;
const HIT = ':scope > rect[fill="transparent"], :scope > circle[fill="transparent"], :scope > ellipse[fill="transparent"]';

export interface OutlineTarget {
  readonly owner: SVGGraphicsElement;
  readonly id: string;
  readonly instances: readonly string[];
}

export function solidItemOutlines(registry: EntityGeometryRegistry, instances: readonly string[]): string {
  return instances.flatMap(id => registry.getResolved(id)?.colliders ?? registry.getDynamicObstacle(id))
    .filter(c => c.mode === 'solid')
    .map(c => worldShapeMarkup(c.shape, 'vector-effect="non-scaling-stroke"')).join('');
}

function outlineGroup(kind: keyof typeof ITEM_OUTLINE_COLOR, id: string, art = ''): SVGGElement {
  const group = svgGroup(art, {
    'data-scene-outline': kind, 'data-item-id': id, 'pointer-events': 'none', 'aria-hidden': 'true',
    stroke: ITEM_OUTLINE_COLOR[kind], fill: 'none', 'stroke-width': 3, 'stroke-linejoin': 'round',
  });
  if (kind === 'collision') group.setAttribute('stroke-dasharray', '7 4');
  return group;
}

/** Copy geometry only, never IDs or product art. When the hit area is painted
 * SVG rather than an explicit touch shape, outline its alpha silhouette. */
function pressOutline(target: OutlineTarget, layer: SVGGElement): SVGGElement | null {
  const { owner, id } = target;
  const hit = owner.querySelector<SVGGraphicsElement>(':scope > [data-scene-hit]')
    ?? owner.querySelector<SVGGraphicsElement>(HIT);
  const node = hit ?? owner;
  const stage = layer.getScreenCTM();
  const view = node.getScreenCTM();
  if (!stage || !view) return null;
  const group = outlineGroup('press', id);
  if (hit) {
    const shape = document.createElementNS('http://www.w3.org/2000/svg', hit.localName);
    for (const name of ['x', 'y', 'width', 'height', 'rx', 'ry', 'cx', 'cy', 'r', 'd', 'points']) {
      const value = hit.getAttribute(name);
      if (value !== null) shape.setAttribute(name, value);
    }
    shape.setAttribute('vector-effect', 'non-scaling-stroke');
    group.appendChild(shape);
  } else {
    const key = svgUid();
    const filter = `press-edge-${key}`;
    if (!owner.id) owner.id = `press-owner-${key}`;
    group.innerHTML = `<defs><filter id="${filter}" x="-10%" y="-10%" width="120%" height="120%">
      <feMorphology in="SourceAlpha" operator="dilate" radius="1.5" result="expanded"/>
      <feComposite in="expanded" in2="SourceAlpha" operator="out" result="edge"/>
      <feFlood flood-color="${ITEM_OUTLINE_COLOR.press}"/>
      <feComposite in2="edge" operator="in"/>
    </filter></defs><use stroke="none" filter="url(#${filter})"/>`;
    group.querySelector('use')!.setAttribute('href', `#${owner.id}`);
  }
  // A use already carries the referenced owner's own transform.
  const frame = hit ? view : (owner.parentNode as SVGGraphicsElement).getScreenCTM();
  if (!frame) return null;
  const { a, b, c, d, e, f } = stage.inverse().multiply(frame);
  group.setAttribute('transform', `matrix(${a} ${b} ${c} ${d} ${e} ${f})`);
  return group;
}

/** One owned transient overlay per scene. Reads the live GM snapshot on each
 * gesture. Nothing here changes hit testing, world geometry or the save. */
export function createItemOutlines(runtime: SceneRuntime, revealAttribute?: string) {
  const pulse = createSceneOpacityPulse(runtime.scope, runtime, {
    durationMs: OUTLINE_MS, reducedDurationMs: OUTLINE_MS, revealAttribute,
    opacityFrames: [{ phase: 0, value: .95 }, { phase: .8, value: .95 }, { phase: 1, value: 0 }],
  });
  let overlay: SVGGElement | null = null;
  const clear = () => {
    pulse.clear();
    overlay?.remove();
    overlay = null;
  };
  runtime.scope.own(runtime.onCommit(() => {
    if (overlay && !pulse.activeOwner()) clear();
  }));
  runtime.scope.own(clear);

  function show(target: OutlineTarget | null, rebind = false) {
    if (!target) { clear(); return; }
    const { owner, id, instances } = target;
    if (rebind && owner === pulse.activeOwner() && overlay?.isConnected) return;
    const { press, collision } = worldClock.settings.diagnostics;
    const layer = owner.ownerSVGElement?.querySelector<SVGGElement>('[data-layer="fx"]');
    if (!layer || (!press && !collision)) { clear(); return; }
    const hit = press && pressOutline(target, layer);
    const solid = collision && solidItemOutlines(runtime.geometry.registry, instances);
    if (!hit && !solid) { clear(); return; }
    overlay?.remove();
    overlay = svgGroup('', { 'pointer-events': 'none', 'aria-hidden': 'true' });
    if (hit) overlay.append(hit);
    if (solid) overlay.append(outlineGroup('collision', id, solid));
    layer.append(overlay);
    if (rebind) pulse.retarget(overlay, owner);
    else pulse(overlay, OUTLINE_MS, owner);
  }
  return { clear, show, activeOwner: pulse.activeOwner };
}
