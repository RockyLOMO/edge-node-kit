/**
 * 统一花间蝴蝶 & 蜜蜂视图层（借用所属场景主时钟驱动，零独立 requestAnimationFrame）。
 * 小屋院子与星光小镇复用同一个 PollinatorLayer + createPollinatorSim + pollinatorArt。
 * 支持点击 / 键盘（Enter、Space）点选昆虫触发 onSelect（英语句子朗读由各接入端经项目语音通道完成），
 * 每只昆虫带独立透明放大热区与 role="button" / aria-label / tabindex；热区以外 pointer-events 不拦截地面点击与镜头拖拽。
 */
import {
  createPollinatorSim,
  type FlowerTarget,
  type PollinatorAgent,
  type PollinatorPersonPosition,
  type PollinatorSim,
  type PollinatorSpecies,
} from '../../../core/scene/ambient/pollinatorSim';
import { renderBeeInnerSVG, renderButterflyInnerSVG } from '../../../renderers/ambient/pollinatorArt';

/**
 * 默认触控热区半径（世界单位，不含昆虫自身 scale）。
 * 小屋与小镇视野高均为 360 世界单位（1180×820 舞台上 1 世界单位 ≈ 2.2 CSS px），
 * 直径 44 世界单位对应约 88–100 CSS px，高于 44–48 CSS px 触控下限，并兼容小镇隐藏星星 radius=22 的热区惯例。
 */
export const POLLINATOR_HIT_RADIUS = 22;

export interface PollinatorSelection {
  readonly id: string;
  readonly species: PollinatorSpecies;
  readonly x: number;
  readonly y: number;
}

export interface PollinatorLayerTickOptions {
  readonly active: boolean;
  readonly motion: boolean;
  /** 当前人物（玩家 + 在场 NPC 人物）世界坐标，传入 sim 用于人靠近惊飞 */
  readonly people?: readonly PollinatorPersonPosition[];
}

export interface PollinatorLayerOptions {
  readonly parent: SVGGElement;
  readonly flowers: readonly FlowerTarget[];
  readonly butterflies: number;
  readonly bees: number;
  readonly maxHopDistance?: number;
  readonly seed?: number;
  readonly scale?: number;
  readonly isVisible?: (x: number, y: number) => boolean;
  readonly onSelect?: (selection: PollinatorSelection) => void;
  readonly hitRadius?: number;
}

interface AgentNode {
  readonly agent: PollinatorAgent;
  readonly root: SVGGElement;
  readonly wing: SVGGElement | null;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const POLLINATOR_LABEL: Readonly<Record<PollinatorSpecies, string>> = {
  bee: 'Bee 蜜蜂',
  butterfly: 'Butterfly 蝴蝶',
};

export class PollinatorLayer {
  private readonly group: SVGGElement;
  private readonly sim: PollinatorSim;
  private readonly nodes: AgentNode[];
  private readonly scale: number;
  private readonly isVisible?: (x: number, y: number) => boolean;
  private readonly onSelect?: (selection: PollinatorSelection) => void;
  private readonly cleanups: Array<() => void> = [];
  private hidden = false;
  private disposed = false;

  constructor(opts: PollinatorLayerOptions) {
    this.scale = opts.scale ?? 1;
    this.isVisible = opts.isVisible;
    this.onSelect = opts.onSelect;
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
    const hitRadius = Math.max(4, opts.hitRadius ?? POLLINATOR_HIT_RADIUS) / this.scale;
    this.nodes = this.sim.agents.map((agent) => this.createAgentNode(agent, hitRadius));
    opts.parent.appendChild(this.group);
    this.paint(false);
  }

  private createAgentNode(agent: PollinatorAgent, hitRadius: number): AgentNode {
    const root = document.createElementNS(SVG_NS, 'g');
    root.setAttribute('class', `${agent.species === 'butterfly' ? 'xw-butterfly' : 'xw-bee'} is-interactive`);
    root.setAttribute('data-pollinator', agent.id);
    root.setAttribute('data-species', agent.species);
    root.setAttribute('role', 'button');
    root.setAttribute('tabindex', '0');
    root.setAttribute('aria-label', POLLINATOR_LABEL[agent.species]);
    root.setAttribute('pointer-events', 'none');
    // 76 单轨：每只昆虫作为独立 GPU 子部件由 Pixi 矩阵驱动飞行位移，避免在共享 fx 纹理里每帧整组重烘
    root.setAttribute('data-gpu-subpart', '');
    root.innerHTML = agent.species === 'butterfly'
      ? renderButterflyInnerSVG(agent.paletteIndex)
      : renderBeeInnerSVG();
    const wing = root.querySelector<SVGGElement>('[data-pollinator-wing]');

    const hit = document.createElementNS(SVG_NS, 'circle');
    hit.setAttribute('class', 'xw-pollinator-hit is-interactive');
    hit.setAttribute('data-pollinator-hit', 'true');
    hit.setAttribute('cx', '0');
    hit.setAttribute('cy', '0');
    hit.setAttribute('r', String(Number(hitRadius.toFixed(2))));
    hit.setAttribute('fill', 'transparent');
    hit.setAttribute('pointer-events', 'all');
    root.appendChild(hit);

    const onClick = (e: Event) => this.activate(agent, root, e);
    const onKeyDown = (e: Event) => {
      const key = (e as KeyboardEvent).key;
      if (key !== 'Enter' && key !== ' ') return;
      e.preventDefault();
      this.activate(agent, root, e);
    };
    root.addEventListener('click', onClick);
    root.addEventListener('keydown', onKeyDown);
    this.cleanups.push(() => {
      root.removeEventListener('click', onClick);
      root.removeEventListener('keydown', onKeyDown);
    });

    this.group.appendChild(root);
    return { agent, root, wing };
  }

  private activate(agent: PollinatorAgent, root: SVGGElement, e: Event): void {
    e.stopPropagation();
    if (this.disposed || this.hidden || root.style.display === 'none') return;
    this.onSelect?.({ id: agent.id, species: agent.species, x: agent.x, y: agent.y });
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

  tick(dtMs: number, opts: PollinatorLayerTickOptions): void {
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
    if (opts.motion) this.sim.step(dtMs, { people: opts.people });
    this.paint(opts.motion);
  }

  private paint(motion: boolean): void {
    for (const { agent, root, wing } of this.nodes) {
      const flip = agent.heading < 0 ? -this.scale : this.scale;
      const tf = `translate(${agent.x.toFixed(1)} ${agent.y.toFixed(1)}) scale(${flip} ${this.scale})`;
      // 属性与实际位置保持一致（含屏外暂时 display:none 的个体），且仅在变化时写 DOM
      if (root.getAttribute('transform') !== tf) root.setAttribute('transform', tf);
      if (root.getAttribute('data-state') !== agent.state) root.setAttribute('data-state', agent.state);
      if (root.getAttribute('data-target-flower') !== agent.targetFlowerId) root.setAttribute('data-target-flower', agent.targetFlowerId);
      if (this.isVisible && !this.isVisible(agent.x, agent.y)) {
        if (root.style.display !== 'none') root.style.display = 'none';
        continue;
      }
      if (root.style.display === 'none') root.style.display = '';
      if (wing) {
        // 76 单轨：Pixi 接管时扇翅缩放由 Pixi 精灵矩阵呈现，不再每帧写 DOM wing transform（避免单只昆虫纹理 key 随扇翅角抖动重烘）
        if (!motion || this.isPixiWorldActive()) {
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

  private isPixiWorldActive(): boolean {
    if (typeof window === 'undefined') return false;
    try {
      const pw = (window as unknown as { __xwPixiWorld?: { stats?: () => { active?: boolean } } }).__xwPixiWorld;
      return Boolean(pw && typeof pw.stats === 'function' && pw.stats().active);
    } catch {
      return false;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.cleanups.splice(0)) off();
    this.group.remove();
  }
}
