import { slidingDoorTrackTransform } from '../../../renderers/objects/door';
import { createDoorMotion } from '../../motion/workbenchMotion';
import { slidingLeafSortY } from '../rendering/sceneDepth';
import type { SceneRenderer } from '../rendering/sceneRenderer';
import type { SceneScope } from '../../scope';

/** Bind once after mounting; update only the moving leaves and the door's live indicators. */
export function bindSlidingDoorLeaves(root: SVGGElement, motionScope?: SceneScope, split?: {
  end: SVGGElement;
  renderer?: Pick<SceneRenderer, 'updatePartDepth'>;
}) {
  const travel = {
    x: Number(root.getAttribute('data-sliding-travel-x') ?? 0),
    y: Number(root.getAttribute('data-sliding-travel-y') ?? 0),
  };
  const start = root.querySelector<SVGGElement>('[data-sliding-leaf="start"]');
  const end = (split?.end ?? root).querySelector<SVGGElement>('[data-sliding-leaf="end"]');
  const recess = root.querySelector<SVGGElement>('[data-door-recess]');
  const sensors = root.querySelectorAll<SVGElement>('[data-sliding-door-light]');
  const parts = split ? [root, split.end].map(part => ({
    part, edge: Number(part.getAttribute('data-door-edge-y')), seam: Number(part.getAttribute('data-door-seam-y')),
  })) : [];
  const applyTransforms = (ratio: number) => {
    for (const { part, edge, seam } of parts) {
      split?.renderer?.updatePartDepth(part, slidingLeafSortY(edge, seam, travel.y, ratio));
    }
    start?.setAttribute('transform', slidingDoorTrackTransform(ratio, travel, 'start'));
    end?.setAttribute('transform', slidingDoorTrackTransform(ratio, travel, 'end'));
    recess?.setAttribute('opacity', String(1 - ratio * .78));
  };
  const motion = motionScope ? createDoorMotion(root, motionScope, applyTransforms) : undefined;
  let previous = Number.NaN;
  const update = (openness: number) => {
    const percent = Math.round(Math.max(0, Math.min(1, openness)) * 100);
    if (percent === previous) return;
    const lit = percent > 0;
    if (Number.isNaN(previous) || lit !== (previous > 0)) {
      const fill = lit ? '#fff0a7' : '#a1dfd8';
      for (const light of sensors) light.setAttribute('fill', fill);
    }
    previous = percent;
    const ratio = percent / 100;
    root.setAttribute('data-door-open', String(percent));
    split?.end.setAttribute('data-door-open', String(percent));
    if (motion) motion.seek(ratio);
    else applyTransforms(ratio);
  };
  return Object.assign(update, { dispose: () => motion?.dispose() });
}
