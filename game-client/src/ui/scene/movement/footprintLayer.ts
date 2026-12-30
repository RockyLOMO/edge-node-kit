/**
 * 47 号 §6：公共脚印效果层（SVG 节点池 + 生命周期）。
 *
 * - 单一地面 FX 子层：画在地面之上、人物 / 树冠 / 建筑之下；pointer-events none、无碰撞、不可点击、不存档、不同步；
 * - 不开自己的 RAF / 定时器：场景在公共帧循环的 tick 阶段调用 `track()`（采样），在 commit 阶段调用 `commit()`（淡出与回收）；
 * - 节点池上限 96（全场 active footprint 上限），超出时淘汰最旧的；每个 actor 按材质保留 1 / 3 枚；
 * - opacity = initial × (1 − age / lifetime)^1.5，按 bornAt 先后淡出；时间由调用方注入（单测注入单调时钟）。
 */
import { ActorMotionController, type ActorGaitState, type MotionInput } from '../../../core/scene/movement/actorMotion';
import {
  FOOTPRINT_SURFACES,
  MAX_FOOTPRINTS_PER_FRAME,
  footprintFillColor,
  footprintSuppression,
  type FootprintKind,
  type FootprintLandingRule,
  type FootprintSample,
  type MotionContactEvent,
} from '../../../core/scene/movement/footsteps';
import { WORLD_HUMAN_FRAME } from '../../../core/scene/actor/indoorActorProfile';
export type { ActorGaitState, MotionInput as FootprintActorInput } from '../../../core/scene/movement/actorMotion';

export const FOOTPRINT_POOL_LIMIT = 96;
export const WATER_SPLASH_POOL_LIMIT = 32;
const WATER_SPLASH_MAX_PER_ACTOR = 2;
const WATER_SPLASH_LIFETIME_MS = 650;
const SVG_NS = 'http://www.w3.org/2000/svg';
/** 超过这么久没再上报的 actor：连同它的脚印一起忘掉（NPC 离场、切图） */
const ACTOR_FORGET_MS = 5000;

export interface FootprintTrackCallbacks {
  readonly onFootfall?: (x: number, y: number, sample: FootprintSample) => void;
  readonly onSplash?: (x: number, y: number, event: MotionContactEvent) => void;
  readonly onContact?: (event: MotionContactEvent) => void;
}

interface FootprintPrint {
  readonly actorKey: string;
  readonly node: SVGGElement;
  bornAt: number;
  lifetimeMs: number;
  baseOpacity: number;
  lastOpacity: number;
}

/** 脚印美术（本地坐标：脚尖朝 -Y，单位 = 世界单位；左右不对称的按 side 水平镜像） */
const FOOTPRINT_ART: Readonly<Record<FootprintKind, string>> = {
  human_bare:
    '<path d="M-2.6 4.6C-3.4 2.4 -3.3 -0.6 -2.9 -2.2C-2.4 -3.4 2.4 -3.4 2.9 -2.2C3.3 -0.6 3.4 2.4 2.6 4.6C1.6 5.4 -1.6 5.4 -2.6 4.6Z"/><circle cx="2.1" cy="-3.9" r="1.25"/><circle cx="0.5" cy="-4.5" r="1"/><circle cx="-0.9" cy="-4.4" r="0.9"/><circle cx="-2.1" cy="-4" r="0.8"/><circle cx="-3" cy="-3.2" r="0.7"/>',
  human_sock:
    '<path d="M-3 4.8C-3.6 2 -3.6 -2.4 -2.6 -4C-1.6 -5.4 1.6 -5.4 2.6 -4C3.6 -2.4 3.6 2 3 4.8C1.8 5.6 -1.8 5.6 -3 4.8Z"/>',
  human_shoe:
    '<path fill-rule="evenodd" d="M-3.6 5C-4.2 2 -4.2 -3 -3 -4.8C-1.8 -6 1.8 -6 3 -4.8C4.2 -3 4.2 2 3.6 5C2 5.8 -2 5.8 -3.6 5ZM-2.4 -2.8h4.8v0.7h-4.8zM-2.6 -0.7h5.2v0.7h-5.2zM-2.4 1.4h4.8v0.7h-4.8z"/>',
  cat:
    '<circle cx="-1.9" cy="-1.5" r="0.75"/><circle cx="-0.7" cy="-2.2" r="0.8"/><circle cx="0.7" cy="-2.2" r="0.8"/><circle cx="1.9" cy="-1.5" r="0.75"/><path d="M-1.7 0.6C-1.9 -0.4 -0.9 -0.9 0 -0.7C0.9 -0.9 1.9 -0.4 1.7 0.6C1.6 1.7 0.8 2.3 0 2C-0.8 2.3 -1.6 1.7 -1.7 0.6Z"/>',
  dog:
    '<ellipse cx="-2.3" cy="-1.7" rx="0.8" ry="1"/><ellipse cx="-0.8" cy="-2.6" rx="0.85" ry="1.05"/><ellipse cx="0.8" cy="-2.6" rx="0.85" ry="1.05"/><ellipse cx="2.3" cy="-1.7" rx="0.8" ry="1"/><path d="M-2.1 0.8C-2.3 -0.5 -1.1 -1.1 0 -0.8C1.1 -1.1 2.3 -0.5 2.1 0.8C1.9 2.1 1 2.8 0 2.5C-1 2.8 -1.9 2.1 -2.1 0.8Z"/>',
  rabbit:
    '<ellipse cx="-2.6" cy="2.2" rx="1.5" ry="3.4"/><ellipse cx="2.6" cy="2.2" rx="1.5" ry="3.4"/><ellipse cx="-2.2" cy="-3.9" rx="1.1" ry="1.5"/><ellipse cx="2.2" cy="-3.9" rx="1.1" ry="1.5"/>',
  duck:
    '<path d="M-0.5 3.6L-3 -2.4L-1.2 -1L0 -3.4L1.2 -1L3 -2.4L0.5 3.6Z"/>',
};

export class FootprintLayer {
  readonly el: SVGGElement;
  private readonly actors = new Map<string, ActorMotionController>();
  private readonly prints: FootprintPrint[] = [];
  private readonly free: SVGGElement[] = [];
  private readonly splashes: FootprintPrint[] = [];
  private readonly splashFree: SVGGElement[] = [];
  private created = 0;
  private splashCreated = 0;

  constructor(parent: Element | null, private readonly humanScale: number = WORLD_HUMAN_FRAME.scale) {
    this.el = document.createElementNS(SVG_NS, 'g');
    this.el.setAttribute('class', 'footprint-layer');
    this.el.setAttribute('data-layer', 'ground-fx');
    this.el.setAttribute('pointer-events', 'none');
    parent?.appendChild(this.el);
  }

  /** 当前场上的脚印数（≤ 96） */
  get activeCount(): number {
    return this.prints.length;
  }

  /** 已创建的节点数（≤ 96，回收后复用，不无限增长） */
  get poolSize(): number {
    return this.created;
  }

  /** 当前场上的水面水花数（≤ 32） */
  get splashCount(): number {
    return this.splashes.length;
  }

  /** 已创建的水花节点数（≤ 32，独立复用，不计入地面脚印池） */
  get splashPoolSize(): number {
    return this.splashCreated;
  }

  /**
   * 采样一个角色这一帧的脚印与接触事件。
   * 54 号 T15：统一消费 ActorMotionController 接触事件流（ground → 地面脚印/音效；water+duck → 水花波纹/水花音效；air/surface=none → 不产装饰）。
   * landing 是 57 号 C11 的落脚点合法性规则：落进桌腿 / 墙 / 未授权水面 / 地板外的印不画、不发足音，并记进 footprintSuppression。
   */
  track(
    input: MotionInput,
    nowMs: number,
    callbacksOrFootfall?: ((x: number, y: number) => void) | FootprintTrackCallbacks,
    landing?: FootprintLandingRule,
  ): void {
    const callbacks: FootprintTrackCallbacks =
      typeof callbacksOrFootfall === 'function' ? { onFootfall: callbacksOrFootfall } : callbacksOrFootfall ?? {};
    let actor = this.actors.get(input.key);
    if (!actor) this.actors.set(input.key, (actor = new ActorMotionController()));
    let count = 0;
    let splashCount = 0;
    const human = input.kind.startsWith('human_');
    const motionInput = {
      ...input,
      humanScale: input.humanScale ?? this.humanScale,
      perspective25d: input.perspective25d ?? (!human || input.gait === 'skip'),
    };
    const canDecorateGround = Boolean(
      input.moving &&
        input.visible &&
        input.surface !== 'none' &&
        input.surface !== 'water' &&
        !input.swimming &&
        !input.airborne &&
        !input.attached,
    );
    actor.advance(motionInput, nowMs, {
      onContact: (event) => {
        callbacks.onContact?.(event);
        if (event.contactKind === 'water' && event.kind === 'duck' && input.visible && input.surface !== 'none') {
          if (++splashCount > MAX_FOOTPRINTS_PER_FRAME) return;
          this.addSplash(input.key, event, nowMs);
          callbacks.onSplash?.(event.x, event.y, event);
        }
      },
      emit: canDecorateGround
        ? (sample) => {
            if (++count > MAX_FOOTPRINTS_PER_FRAME) return;
            // 57 号 C11：落脚点不合法的那一枚压下（只压这一枚，不裁掉根节点前方的印迹）
            const reason = landing?.(sample, input.kind) ?? null;
            if (reason) {
              footprintSuppression[reason] += 1;
              return;
            }
            this.add(input.key, sample, nowMs, Boolean(input.snow));
            callbacks.onFootfall?.(sample.x, sample.y, sample);
          }
        : undefined,
    });
  }

  forget(key: string): void { this.actors.delete(key); }

  gaitOf(key: string): ActorGaitState | null {
    return this.actors.get(key)?.state ?? null;
  }

  /** 帧提交阶段：淡出、到期回收、清理离场 actor。只在数值变化时写属性。 */
  commit(nowMs: number): void {
    this.fadeList(this.prints, this.free, nowMs);
    this.fadeList(this.splashes, this.splashFree, nowMs);
    for (const [key, actor] of this.actors) {
      if (nowMs - actor.lastSeenMs > ACTOR_FORGET_MS) {
        this.actors.delete(key);
        for (let i = this.prints.length - 1; i >= 0; i--) if (this.prints[i].actorKey === key) this.releaseFrom(this.prints, this.free, i);
        for (let i = this.splashes.length - 1; i >= 0; i--) if (this.splashes[i].actorKey === key) this.releaseFrom(this.splashes, this.splashFree, i);
      }
    }
  }

  /** 立刻清掉（切图、卸载、重挂 SVG）：不会复活旧脚印或旧水花 */
  clear(): void {
    for (let i = this.prints.length - 1; i >= 0; i--) this.releaseFrom(this.prints, this.free, i);
    for (let i = this.splashes.length - 1; i >= 0; i--) this.releaseFrom(this.splashes, this.splashFree, i);
    this.actors.clear();
  }

  private fadeList(list: FootprintPrint[], pool: SVGGElement[], nowMs: number): void {
    for (let i = list.length - 1; i >= 0; i--) {
      const p = list[i]!;
      const age = nowMs - p.bornAt;
      if (age >= p.lifetimeMs) {
        this.releaseFrom(list, pool, i);
        continue;
      }
      const k = Math.max(0, 1 - age / p.lifetimeMs);
      const opacity = Math.round(p.baseOpacity * Math.pow(k, 1.5) * 100) / 100;
      if (opacity !== p.lastOpacity) {
        p.lastOpacity = opacity;
        p.node.setAttribute('opacity', String(opacity));
      }
    }
  }

  private add(actorKey: string, sample: FootprintSample, nowMs: number, snow = false): void {
    const rule = FOOTPRINT_SURFACES[sample.surface];
    if (rule.maxPerActor <= 0) return;
    // 每 actor 上限先执行（按 bornAt 顺序淘汰最旧的）；换材质时立即遵守新上限
    let mine = 0;
    for (const p of this.prints) if (p.actorKey === actorKey) mine++;
    for (let i = 0; i < this.prints.length && mine >= rule.maxPerActor; ) {
      if (this.prints[i].actorKey === actorKey) {
        this.releaseFrom(this.prints, this.free, i);
        mine--;
      } else i++;
    }
    // 全场池上限：淘汰最旧的
    while (this.prints.length >= FOOTPRINT_POOL_LIMIT) this.releaseFrom(this.prints, this.free, 0);

    const node = this.free.pop() ?? this.createNode();
    if (node.dataset.kind !== sample.kind) {
      node.dataset.kind = sample.kind;
      node.innerHTML = FOOTPRINT_ART[sample.kind];
    }
    node.dataset.surface = sample.surface;
    node.dataset.actor = actorKey;
    node.dataset.snow = snow ? '1' : '0';
    node.setAttribute('fill', footprintFillColor(sample.surface, snow));
    node.setAttribute('transform', `translate(${sample.x.toFixed(1)} ${sample.y.toFixed(1)}) rotate(${sample.rotDeg.toFixed(0)}) scale(${sample.side} 1)`);
    node.setAttribute('opacity', String(rule.opacity));
    node.style.display = '';
    this.prints.push({ actorKey, node, bornAt: nowMs, lifetimeMs: rule.lifetimeMs, baseOpacity: rule.opacity, lastOpacity: rule.opacity });
  }

  private addSplash(actorKey: string, event: MotionContactEvent, nowMs: number): void {
    let mine = 0;
    for (const s of this.splashes) if (s.actorKey === actorKey) mine++;
    for (let i = 0; i < this.splashes.length && mine >= WATER_SPLASH_MAX_PER_ACTOR; ) {
      if (this.splashes[i].actorKey === actorKey) {
        this.releaseFrom(this.splashes, this.splashFree, i);
        mine--;
      } else i++;
    }
    while (this.splashes.length >= WATER_SPLASH_POOL_LIMIT) this.releaseFrom(this.splashes, this.splashFree, 0);

    const node = this.splashFree.pop() ?? this.createSplashNode();
    node.dataset.surface = 'water';
    node.dataset.actor = actorKey;
    node.setAttribute('transform', `translate(${event.x.toFixed(1)} ${event.y.toFixed(1)})`);
    node.setAttribute('opacity', '0.55');
    node.style.display = '';
    this.splashes.push({ actorKey, node, bornAt: nowMs, lifetimeMs: WATER_SPLASH_LIFETIME_MS, baseOpacity: 0.55, lastOpacity: 0.55 });
  }

  private createNode(): SVGGElement {
    this.created += 1;
    const g = document.createElementNS(SVG_NS, 'g');
    g.setAttribute('class', 'footprint');
    g.style.display = 'none';
    this.el.appendChild(g);
    return g;
  }

  private createSplashNode(): SVGGElement {
    this.splashCreated += 1;
    const g = document.createElementNS(SVG_NS, 'g');
    g.setAttribute('class', 'water-splash');
    g.dataset.kind = 'water_splash';
    g.innerHTML =
      '<ellipse rx="7" ry="3.5" fill="none" stroke="#BAE6FD" stroke-width="1.3"/><ellipse rx="4.2" ry="2.1" fill="none" stroke="#E0F2FE" stroke-width="1"/>';
    g.style.display = 'none';
    this.el.appendChild(g);
    return g;
  }

  private releaseFrom(list: FootprintPrint[], pool: SVGGElement[], index: number): void {
    const [p] = list.splice(index, 1);
    p.node.style.display = 'none';
    pool.push(p.node);
  }
}
