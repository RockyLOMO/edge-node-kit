/**
 * 统一花间蝴蝶 & 蜜蜂视图层（借用所属场景主时钟驱动，零独立 requestAnimationFrame）。
 * 小屋院子与星光小镇复用同一个 PollinatorLayer + createPollinatorSim + pollinatorArt。
 */
import { createPollinatorSim, type FlowerTarget, type PollinatorAgent, type PollinatorSim } from '../../../core/scene/ambient/pollinatorSim';
import { renderBeeInnerSVG, renderButterflyInnerSVG } from '../../../renderers/ambient/pollinatorArt';

export interface PollinatorLayerOptions {
  readonly parent: SVGGElement;
  readonly flowers: readonly FlowerTarget[];
  readonly butterflies: number;
  readonly bees: number;
  readonly maxHopDistance?: number;
  readonly seed?: number;
  readonly scale?: number;
  readonly isVisible?: (x: number, y: number) => boolean;
}

interface AgentNode {
  readonly agent: PollinatorAgent;
  readonly root: SVGGElement;
  readonly wing: SVGGElement | null;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

export class PollinatorLayer {
  private readonly group: SVGGElement;
  private readonly sim: PollinatorSim;
  private readonly nodes: AgentNode[];
  private readonly scale: number;
  private readonly isVisible?: (x: number, y: number) => boolean;
  private hidden = false;

  constructor(opts: PollinatorLayerOptions) {
    this.scale = opts.scale ?? 1;
    this.isVisible = opts.isVisible;
    this.sim = createPollinatorSim({
      flowers: opts.flowers,
      butterflies: opts.butterflies,
      bees: opts.bees,
      maxHopDistance: opts.maxHopDistance,
      seed: opts.seed,
    });
    this.group = document.createElementNS(SVG_NS, 'g');
    this.group.setAttribute('class', 'xw-pollinator-layer');
    this.group.setAttribute('data-pollinator-layer', 'true');
    this.group.setAttribute('pointer-events', 'none');
    this.nodes = this.sim.agents.map((agent) => {
      const root = document.createElementNS(SVG_NS, 'g');
      root.setAttribute('class', agent.species === 'butterfly' ? 'xw-butterfly' : 'xw-bee');
      root.setAttribute('data-pollinator', agent.id);
      root.setAttribute('data-species', agent.species);
      root.innerHTML = agent.species === 'butterfly'
        ? renderButterflyInnerSVG(agent.paletteIndex)
        : renderBeeInnerSVG();
      this.group.appendChild(root);
      return {
        agent,
        root,
        wing: root.querySelector<SVGGElement>('[data-pollinator-wing]'),
      };
    });
    opts.parent.appendChild(this.group);
    this.paint(false);
  }

  get element(): SVGGElement {
    return this.group;
  }

  reattach(parent: SVGGElement): void {
    if (this.group.parentNode !== parent) parent.appendChild(this.group);
  }

  setFlowers(flowers: readonly FlowerTarget[]): void {
    this.sim.setFlowers(flowers);
  }

  tick(dtMs: number, opts: { readonly active: boolean; readonly motion: boolean }): void {
    if (!opts.active) {
      if (!this.hidden) {
        this.group.style.display = 'none';
        this.hidden = true;
      }
      return;
    }
    if (this.hidden) {
      this.group.style.display = '';
      this.hidden = false;
    }
    if (opts.motion) this.sim.step(dtMs);
    this.paint(opts.motion);
  }

  private paint(motion: boolean): void {
    for (const { agent, root, wing } of this.nodes) {
      if (this.isVisible && !this.isVisible(agent.x, agent.y)) {
        if (root.style.display !== 'none') root.style.display = 'none';
        continue;
      }
      if (root.style.display === 'none') root.style.display = '';
      const flip = agent.heading < 0 ? -this.scale : this.scale;
      root.setAttribute('transform', `translate(${agent.x.toFixed(1)} ${agent.y.toFixed(1)}) scale(${flip} ${this.scale})`);
      root.setAttribute('data-state', agent.state);
      root.setAttribute('data-target-flower', agent.targetFlowerId);
      if (wing) {
        if (!motion) {
          wing.removeAttribute('transform');
        } else if (agent.species === 'butterfly') {
          const amp = agent.state === 'resting' ? 0.14 : 0.36;
          const sx = 0.82 + Math.sin(agent.wingPhase) * amp;
          wing.setAttribute('transform', `scale(${sx.toFixed(3)} 1)`);
        } else {
          const amp = agent.state === 'resting' ? 0.18 : 0.42;
          const sy = 0.72 + Math.sin(agent.wingPhase) * amp;
          wing.setAttribute('transform', `translate(0 -4.8) scale(1 ${sy.toFixed(3)}) translate(0 4.8)`);
        }
      }
    }
  }

  dispose(): void {
    this.group.remove();
  }
}
