import type { ResidentMemory } from '../../../../../shared/education/questCatalog';
import { memoryProps } from '../../../renderers/actor/residentMemory';
import { svgGroup } from '../../dom';
import { motionOn } from '../../feedback';
import { createKeyframeSampler } from '../../motion/workbenchMotion';
import type { SceneRenderer, RenderEntitySnapshot } from '../rendering/sceneRenderer';
import type { SceneRuntime } from '../sceneRuntime';

export interface ResidentStoryScene {
  readonly runtime: Pick<SceneRuntime, 'scope' | 'onTick'>;
  readonly renderer: Pick<SceneRenderer, 'getNode' | 'getSnapshot'>;
}

/** Use only an idle, visible palm. An active job, a carried item and a walking rig keep both hands. */
function freePalm(actor: SVGGraphicsElement, side: number) {
  if (actor.querySelector('[data-slot-item],.gesture-prop,.rig-arm:not([data-action="stand"])')) return;
  const inverse = actor.getScreenCTM()?.inverse();
  if (!inverse) return;
  const hands = Array.from(actor.querySelectorAll<SVGGraphicsElement>('.layer-hand[data-grip="relaxed"]'))
    .map(hand => hand.getBoundingClientRect()).filter(box => box.width > 0 && box.height > 0)
    .map(box => new DOMPoint(box.x + box.width / 2, box.y + box.height / 2).matrixTransform(inverse));
  return hands.sort((a,b) => side * (b.x - a.x))[0];
}

const running = new WeakMap<SVGElement, () => void>();
const REVEAL_MS = 850;
const HOLD_MS = 3200;

/** Attached to the real actor so depth, camera motion and culling remain the renderer's job. */
export function showResidentEpilogue(scene: ResidentStoryScene, npcId: string, memory: ResidentMemory): boolean {
  const { renderer, runtime } = scene;
  const actor = renderer.getNode(npcId) as SVGGraphicsElement | null;
  const pose = renderer.getSnapshot(npcId);
  if (!runtime.scope.active || !actor?.isConnected || !pose?.visible || !pose.bounds) return false;
  running.get(actor)?.();
  const prop = memoryProps[memory.prop];
  const group = svgGroup(prop.draw(), {
    'data-resident-epilogue': memory.beatId, 'data-memory-prop': memory.prop,
    'aria-hidden': 'true', 'pointer-events': 'none',
  });
  const part = group.querySelector<SVGGElement>('[data-memory-motion]')!;
  const h = pose.bounds.height;
  const scale = h / 114;
  let side = 1;
  let previous = pose;
  const place = (next: RenderEntitySnapshot) => {
    const player = renderer.getSnapshot('player');
    side = player && player.x > next.x ? -1 : 1;
    const thought = prop.placement === 'thought';
    const palm = !thought && !next.walking && !next.poseLocked ? freePalm(actor, side) : undefined;
    const x = palm ? palm.x + side * 20 * scale : side * h * .46;
    const y = thought ? -h * .74 : palm ? Math.max(-h * .43, Math.min(-h * .31, palm.y - 4 * scale)) : -h * .39;
    group.setAttribute('transform', `translate(${x} ${y}) scale(${scale})`);
    group.setAttribute('data-memory-anchor', thought ? 'thought' : palm ? 'palm' : 'side');
    previous = next;
  };
  place(pose);
  actor.appendChild(group);
  const reveal = createKeyframeSampler(REVEAL_MS, [
    { phase: 0, value: 0 }, { phase: .28, value: .2 }, { phase: .77, value: .94 }, { phase: 1, value: 1 },
  ]);
  let elapsed = 0;
  let revealed = false;
  const paint = () => {
    const animated = motionOn();
    const t = animated ? reveal.sample(elapsed, true) : 1;
    revealed = t >= 1;
    if (prop.motion === 'light') part.setAttribute('opacity', String(t));
    else if (prop.motion === 'place') part.setAttribute('transform', `translate(${-side * 17 * (1-t)} ${-13 * (1-t)}) rotate(${-side * 30 * (1-t)})`);
    else if (prop.motion === 'unfold') part.setAttribute('transform', `translate(${side * -20 * (1-t)} 0) scale(${.14 + .86*t} 1)`);
    else part.setAttribute('transform', `translate(0 ${-14 * (1-t)}) scale(1 ${.14 + .86*t})`);
    if (revealed) group.setAttribute('data-memory-ready', 'true');
  };
  paint();
  const off = runtime.onTick(dt => {
    elapsed += dt;
    const next = renderer.getSnapshot(npcId);
    if (elapsed >= HOLD_MS || !actor.isConnected || !next?.visible || renderer.getNode(npcId) !== actor) return stop();
    if (next.facing !== previous.facing || next.walking !== previous.walking || next.appearanceKey !== previous.appearanceKey) place(next);
    if (!revealed) paint();
  });
  const stop = runtime.scope.own(() => {
    off();
    reveal.dispose();
    group.remove();
    running.delete(actor);
  });
  running.set(actor, stop);
  return true;
}
