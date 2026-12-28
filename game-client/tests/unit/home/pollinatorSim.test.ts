import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPollinatorSim, POLLINATOR_BEHAVIOR, type FlowerTarget } from '../../../src/core/scene/ambient/pollinatorSim';
import { POLLINATOR_HIT_RADIUS, PollinatorLayer } from '../../../src/ui/scene/ambient/pollinatorLayer';
import { GARDEN, gardenFlowerTargets } from '../../../src/core/scene/home/homeLayout';
import { renderBeeInnerSVG, renderButterflyInnerSVG } from '../../../src/renderers/ambient/pollinatorArt';
import { HOME_MAP_ID, buildHomeEntityRegistry } from '../../../src/core/scene/home/homeEntities';
import { canOccupy } from '../../../src/core/scene/navigation/collision';
import { PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { POLLINATOR_LINES, pollinatorSpeechId } from '../../../src/core/voice/pollinator.mjs';
import { SpeechVariantRotator } from '../../../src/core/scene/voice/speechGroups.mjs';
import { loadContent } from '../../helpers';

function spreadFlowers(): FlowerTarget[] {
  return [
    { id: 'f1', x: 300, y: 200, rx: 20, ry: 10 },
    { id: 'f2', x: 560, y: 210, rx: 20, ry: 10 },
    { id: 'f3', x: 820, y: 200, rx: 20, ry: 10 },
    { id: 'f4', x: 340, y: 440, rx: 20, ry: 10 },
    { id: 'f5', x: 600, y: 450, rx: 20, ry: 10 },
    { id: 'f6', x: 860, y: 440, rx: 20, ry: 10 },
  ];
}

describe('pollinatorSim: shared flower-landing butterflies & bees + upper yard flower beds', () => {
  it('garden exposes 7 flower beds including 3 upper-yard beds without blocking pool-north passage at x=1520', () => {
    expect(GARDEN.flowers).toHaveLength(7);
    const targets = gardenFlowerTargets();
    expect(targets.map((t) => t.id)).toEqual([
      'garden_flower_01',
      'garden_flower_02',
      'garden_flower_03',
      'garden_flower_04',
      'garden_flower_05',
      'garden_flower_06',
      'garden_flower_07',
    ]);
    const content = loadContent();
    const registry = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true });
    const colliders = registry.queryMapColliders(HOME_MAP_ID);
    expect(canOccupy({ x: 1520, y: 150 - 11 - 0.5 }, PLAYER_FOOTPRINT, colliders)).toBe(true);
  });

  it('agents deterministically fly between different flowers, land, rest, and depart again', () => {
    const flowers = gardenFlowerTargets();
    const sim = createPollinatorSim({ flowers, butterflies: 2, bees: 2, seed: 99, maxHopDistance: 460 });
    expect(sim.agents).toHaveLength(4);
    expect(sim.agents.filter((a) => a.species === 'butterfly')).toHaveLength(2);
    expect(sim.agents.filter((a) => a.species === 'bee')).toHaveLength(2);

    const visitedByAgent = new Map<string, Set<string>>();
    const sawStates = new Map<string, Set<string>>();
    for (const a of sim.agents) {
      visitedByAgent.set(a.id, new Set([a.targetFlowerId]));
      sawStates.set(a.id, new Set([a.state]));
    }

    for (let step = 0; step < 600; step++) {
      sim.step(100); // 60s total
      for (const a of sim.agents) {
        visitedByAgent.get(a.id)!.add(a.targetFlowerId);
        sawStates.get(a.id)!.add(a.state);
        expect(Number.isFinite(a.x) && Number.isFinite(a.y)).toBe(true);
        if (a.state === 'flying' && a.lastFlowerId) {
          expect(a.targetFlowerId).not.toBe(a.lastFlowerId);
        }
      }
    }

    for (const a of sim.agents) {
      expect(visitedByAgent.get(a.id)!.size, `${a.id} visits multiple flowers`).toBeGreaterThanOrEqual(2);
      expect(sawStates.get(a.id)!.has('flying'), `${a.id} flies`).toBe(true);
      expect(sawStates.get(a.id)!.has('resting'), `${a.id} pauses on flowers`).toBe(true);
    }

    expect(renderButterflyInnerSVG(0)).toContain('data-pollinator-wing="true"');
    expect(renderBeeInnerSVG()).toContain('data-pollinator-wing="true"');
  });

  it('handles empty flower lists and zero/negative dt safely', () => {
    const empty = createPollinatorSim({ flowers: [], butterflies: 2, bees: 2 });
    expect(empty.agents).toEqual([]);
    expect(() => empty.step(100)).not.toThrow();

    const sim = createPollinatorSim({ flowers: [{ id: 'f1', x: 100, y: 100, rx: 20, ry: 10 }], butterflies: 1, bees: 0 });
    const start = { x: sim.agents[0]!.x, y: sim.agents[0]!.y };
    sim.step(0);
    sim.step(-50);
    sim.step(Number.NaN);
    sim.step(Number.POSITIVE_INFINITY);
    expect({ x: sim.agents[0]!.x, y: sim.agents[0]!.y }).toEqual(start);
  });

  it('keeps realistic tuning defaults: slow cruise, long flower stays, bounded approach & cooldown', () => {
    expect(POLLINATOR_BEHAVIOR.butterflySpeed[1]).toBeLessThan(42); // 旧蝴蝶最低速 42
    expect(POLLINATOR_BEHAVIOR.beeSpeed[1]).toBeLessThan(74); // 旧蜜蜂最低速 74
    expect(POLLINATOR_BEHAVIOR.butterflyRestMs).toEqual([6000, 11000]);
    expect(POLLINATOR_BEHAVIOR.beeRestMs).toEqual([4500, 8000]);
    expect(POLLINATOR_BEHAVIOR.approachRadius).toBeGreaterThanOrEqual(60);
    expect(POLLINATOR_BEHAVIOR.startleCooldownMs).toBeGreaterThanOrEqual(10000);
  });

  it('flies slowly with gentle continuous motion and rests 6–11s (butterfly) / 4.5–8s (bee), visiting >=2 flowers in 60s undisturbed', () => {
    const flowers = gardenFlowerTargets();
    const sim = createPollinatorSim({ flowers, butterflies: 3, bees: 3, seed: 20261227, maxHopDistance: 460 });
    const landed = sim.agents.map((a) => new Set<string>(a.state === 'resting' ? [a.targetFlowerId] : []));
    const netFlightSpeeds: number[][] = sim.agents.map(() => []);
    const restDurations: number[][] = sim.agents.map(() => []);
    const landAt = new Map<string, number>();
    const prev = sim.agents.map((a) => ({ state: a.state, x: a.x, y: a.y, startX: a.startX, startY: a.startY, dur: a.flightDurationMs }));

    for (let step = 0; step < 1200; step++) {
      sim.step(100); // 120s simulated at 10 Hz
      const now = (step + 1) * 100;
      sim.agents.forEach((a, i) => {
        const p = prev[i]!;
        if (a.state === 'resting') landed[i]!.add(a.targetFlowerId);
        if (p.state === 'flying' && a.state === 'resting') {
          const netSpeed = Math.hypot(a.x - p.startX, a.y - p.startY) / (p.dur / 1000);
          netFlightSpeeds[i]!.push(netSpeed);
          landAt.set(a.id, now);
        }
        if (p.state === 'resting' && a.state === 'flying' && landAt.has(a.id)) {
          restDurations[i]!.push(now - landAt.get(a.id)! - 100);
          landAt.delete(a.id);
        }
        if (a.state === 'flying' && p.state === 'flying') {
          const stepDist = Math.hypot(a.x - p.x, a.y - p.y);
          expect(stepDist, `${a.id} moves continuously without teleport`).toBeLessThan(40);
        }
        p.state = a.state;
        p.x = a.x;
        p.y = a.y;
        p.startX = a.startX;
        p.startY = a.startY;
        p.dur = a.flightDurationMs;
      });
    }

    sim.agents.forEach((a, i) => {
      expect(landed[i]!.size, `${a.id} physically lands on >=2 flowers in 60s`).toBeGreaterThanOrEqual(2);
      expect(netFlightSpeeds[i]!.length).toBeGreaterThan(2);
      const speeds = netFlightSpeeds[i]!;
      const maxSpeed = Math.max(...speeds);
      const avgSpeed = speeds.reduce((s, v) => s + v, 0) / speeds.length;
      if (a.species === 'butterfly') {
        expect(maxSpeed).toBeLessThanOrEqual(POLLINATOR_BEHAVIOR.butterflySpeed[1] + 0.5);
        expect(avgSpeed).toBeGreaterThan(15);
        expect(avgSpeed).toBeLessThan(42);
        for (const ms of restDurations[i]!) {
          expect(ms).toBeGreaterThanOrEqual(POLLINATOR_BEHAVIOR.butterflyRestMs[0] - 150);
          expect(ms).toBeLessThanOrEqual(POLLINATOR_BEHAVIOR.butterflyRestMs[1] + 150);
        }
      } else {
        expect(maxSpeed).toBeLessThanOrEqual(POLLINATOR_BEHAVIOR.beeSpeed[1] + 0.5);
        expect(avgSpeed).toBeGreaterThan(25);
        expect(avgSpeed).toBeLessThan(74);
        for (const ms of restDurations[i]!) {
          expect(ms).toBeGreaterThanOrEqual(POLLINATOR_BEHAVIOR.beeRestMs[0] - 150);
          expect(ms).toBeLessThanOrEqual(POLLINATOR_BEHAVIOR.beeRestMs[1] + 150);
        }
      }
      expect(restDurations[i]!.length).toBeGreaterThanOrEqual(3);
    });
  });

  it('stays on flowers when people remain outside approachRadius (no frequent interruption of long rests)', () => {
    const flowers = spreadFlowers();
    const sim = createPollinatorSim({ flowers, butterflies: 2, bees: 2, seed: 11 });
    // 所有人站在离任何花中心至少 approachRadius + 120 的外圈远处
    const farPeople = [{ x: -600, y: -600 }, { x: 2200, y: 2200 }];
    const restDurations: number[] = [];
    const landedAt = new Map<string, number>();
    const prevStates = sim.agents.map((a) => a.state);
    for (let step = 0; step < 600; step++) {
      sim.step(100, { people: farPeople });
      sim.agents.forEach((a, i) => {
        if (prevStates[i] === 'flying' && a.state === 'resting') landedAt.set(a.id, step * 100 + 100);
        if (prevStates[i] === 'resting' && a.state === 'flying' && landedAt.has(a.id)) {
          restDurations.push(step * 100 - landedAt.get(a.id)!);
          landedAt.delete(a.id);
        }
        expect(a.lastStartleMs).toBe(Number.NEGATIVE_INFINITY);
        prevStates[i] = a.state;
      });
    }
    expect(restDurations.length).toBeGreaterThan(10);
    for (const ms of restDurations) expect(ms).toBeGreaterThanOrEqual(4500 - 150);
  });

  it('startles from current flower to a DIFFERENT flower when a person enters radius, locks target until landing, then resumes long rest', () => {
    const flowers = spreadFlowers();
    for (const targetSpecies of ['butterfly', 'bee'] as const) {
      const single = createPollinatorSim({
        flowers,
        butterflies: targetSpecies === 'butterfly' ? 1 : 0,
        bees: targetSpecies === 'bee' ? 1 : 0,
        seed: 17,
      });
      const a = single.agents[0]!;
      // 确保初始处于停留状态
      let guard = 0;
      while (a.state !== 'resting' && guard++ < 500) single.step(50);
      expect(a.state).toBe('resting');
      const fromFlower = a.targetFlowerId;
      const threat = { x: a.x + POLLINATOR_BEHAVIOR.approachRadius - 10, y: a.y };

      single.step(50, { people: [threat] });
      expect(a.state, 'person within approachRadius startles resting insect immediately').toBe('flying');
      expect(a.targetFlowerId).not.toBe(fromFlower);
      const lockedTarget = a.targetFlowerId;

      // 飞行途中即使旁边一直有人，也锁定新花目标不来回改
      let flightSteps = 0;
      while (a.state === 'flying' && flightSteps++ < 2000) {
        single.step(50, { people: [{ x: a.x + 5, y: a.y }] });
        expect(a.targetFlowerId).toBe(lockedTarget);
      }
      expect(a.state).toBe('resting');
      expect(a.targetFlowerId).not.toBe(fromFlower);
      expect(a.lastFlowerId).toBe(fromFlower);
      const landedRest = a.restRemainingMs;
      const [minRest, maxRest] = targetSpecies === 'butterfly' ? POLLINATOR_BEHAVIOR.butterflyRestMs : POLLINATOR_BEHAVIOR.beeRestMs;
      expect(landedRest).toBeGreaterThanOrEqual(minRest - 100);
      expect(landedRest).toBeLessThanOrEqual(maxRest);

      // 人离开后：完整享受长停留不被惊飞（lastStartleMs 不再增长）
      const startleStamp = a.lastStartleMs;
      const far = [{ x: a.x + 4000, y: a.y + 4000 }];
      let leftRest = 0;
      while (a.state === 'resting' && leftRest < maxRest + 500) {
        single.step(50, { people: far });
        leftRest += 50;
      }
      expect(leftRest).toBeGreaterThanOrEqual(minRest - 150);
      expect(a.lastStartleMs).toBe(startleStamp);
    }
  });

  it('applies startle cooldown/hysteresis when a person camps beside the insect and never hovers on the same flower', () => {
    const flowers = spreadFlowers();
    const sim = createPollinatorSim({ flowers, butterflies: 1, bees: 0, seed: 23 });
    const a = sim.agents[0]!;
    let startles = 0;
    const prevStates = [a.state];
    for (let step = 0; step < 600; step++) {
      // 人一直贴着昆虫当前所在位置（无论落到哪朵新花旁都有人）
      sim.step(100, { people: [{ x: a.x + 12, y: a.y + 4 }] });
      if (prevStates[0] === 'resting' && a.state === 'flying') {
        startles += 1;
        expect(a.targetFlowerId).not.toBe(a.lastFlowerId);
      }
      prevStates[0] = a.state;
    }
    // 60 秒里被紧贴骚扰，起飞次数受冷却约束，绝不每帧切换（理论上限约 60000/15000 ≈ 4 次）
    expect(startles).toBeGreaterThanOrEqual(1);
    expect(startles).toBeLessThanOrEqual(Math.ceil(60_000 / POLLINATOR_BEHAVIOR.startleCooldownMs) + 1);
  });

  it('does not startle-hop to the same flower when only one flower exists, and keeps single-arg step(dtMs) compatible', () => {
    const oneFlower: FlowerTarget[] = [{ id: 'only', x: 200, y: 200, rx: 18, ry: 8 }];
    const sim = createPollinatorSim({ flowers: oneFlower, butterflies: 1, bees: 0, seed: 31 });
    for (let i = 0; i < 200; i++) {
      sim.step(50, { people: [{ x: sim.agents[0]!.x, y: sim.agents[0]!.y }] });
      expect(sim.agents[0]!.targetFlowerId).toBe('only');
      expect(sim.agents[0]!.lastStartleMs).toBe(Number.NEGATIVE_INFINITY);
    }

    const base = createPollinatorSim({ flowers: spreadFlowers(), butterflies: 2, bees: 2, seed: 55 });
    const a1 = createPollinatorSim({ flowers: spreadFlowers(), butterflies: 2, bees: 2, seed: 55 });
    const a2 = createPollinatorSim({ flowers: spreadFlowers(), butterflies: 2, bees: 2, seed: 55 });
    const initialX = a1.agents[0]!.x;
    for (let i = 0; i < 200; i++) {
      a1.step(50);
      a2.step(50, undefined);
      base.step(50, { people: [] });
    }
    // 单参 step(dtMs) 与不传/空上下文行为完全一致，且 10s 内确实在动
    expect(a1.agents.map((a) => [a.x, a.y, a.state])).toEqual(a2.agents.map((a) => [a.x, a.y, a.state]));
    expect(a1.agents.map((a) => [a.x, a.y, a.state])).toEqual(base.agents.map((a) => [a.x, a.y, a.state]));
    expect(Math.abs(a1.agents[0]!.x - initialX) + a1.agents.filter((a) => a.state !== 'resting').length).toBeGreaterThan(0);
  });
});

/** 轻量假 SVG DOM（vitest 为 node 环境、项目未装 jsdom），支持 innerHTML 翅膀节点、事件冒泡与 stopPropagation */
class FakeSvgEl {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly style: { display?: string } = {};
  readonly children: FakeSvgEl[] = [];
  readonly listeners = new Map<string, Set<(e: FakeEvent) => void>>();
  parentNode: FakeSvgEl | null = null;
  private html = '';

  constructor(tag: string) {
    this.tagName = tag;
  }

  get innerHTML(): string {
    return this.html;
  }

  set innerHTML(value: string) {
    this.html = value;
    this.children.length = 0;
    if (value.includes('data-pollinator-wing')) {
      const wing = new FakeSvgEl('g');
      wing.setAttribute('data-pollinator-wing', 'true');
      this.appendChild(wing);
    }
  }

  setAttribute(k: string, v: string): void {
    this.attrs.set(k, String(v));
  }

  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }

  removeAttribute(k: string): void {
    this.attrs.delete(k);
  }

  appendChild<T extends FakeSvgEl>(child: T): T {
    if (child.parentNode) {
      const idx = child.parentNode.children.indexOf(child);
      if (idx >= 0) child.parentNode.children.splice(idx, 1);
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }

  addEventListener(type: string, fn: (e: FakeEvent) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }

  removeEventListener(type: string, fn: (e: FakeEvent) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  matches(selector: string): boolean {
    const m = /^\[([^\]="]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (!m) return false;
    const val = this.getAttribute(m[1]!);
    return m[2] === undefined ? val !== null : val === m[2];
  }

  querySelector(selector: string): FakeSvgEl | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeSvgEl[] {
    const out: FakeSvgEl[] = [];
    const walk = (node: FakeSvgEl) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

interface FakeEvent {
  type: string;
  key?: string;
  stopped: boolean;
  defaultPrevented: boolean;
  stopPropagation(): void;
  preventDefault(): void;
}

function fire(node: FakeSvgEl, type: string, key?: string): FakeEvent {
  const event: FakeEvent = {
    type,
    ...(key !== undefined ? { key } : {}),
    stopped: false,
    defaultPrevented: false,
    stopPropagation() {
      this.stopped = true;
    },
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
  let cur: FakeSvgEl | null = node;
  while (cur) {
    for (const fn of [...(cur.listeners.get(type) ?? [])]) fn(event);
    if (event.stopped) break;
    cur = cur.parentNode;
  }
  return event;
}

function rootPosition(root: FakeSvgEl): { x: number; y: number } {
  const m = /translate\(([-\d.]+) ([-\d.]+)\)/.exec(root.getAttribute('transform') ?? '');
  return { x: Number(m?.[1] ?? 0), y: Number(m?.[2] ?? 0) };
}

describe('PollinatorLayer: accessible click hit targets, callback and people context', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function mountLayer(overrides: Partial<ConstructorParameters<typeof PollinatorLayer>[0]> = {}) {
    vi.stubGlobal('document', { createElementNS: (_ns: string, tag: string) => new FakeSvgEl(tag) });
    const parent = new FakeSvgEl('g');
    const layer = new PollinatorLayer({
      parent: parent as unknown as SVGGElement,
      flowers: spreadFlowers(),
      butterflies: 2,
      bees: 2,
      seed: 99,
      ...overrides,
    });
    const roots = (layer.element as unknown as FakeSvgEl).querySelectorAll('[data-pollinator]');
    return { parent, layer, roots };
  }

  it('gives each insect a generous transparent hit circle, button semantics and bilingual aria-label without enabling group-wide hit blocking', () => {
    const { layer, roots } = mountLayer();
    expect(layer.element.getAttribute('pointer-events')).toBe('none');
    expect(roots).toHaveLength(4);
    for (const root of roots) {
      expect(root.getAttribute('role')).toBe('button');
      expect(root.getAttribute('tabindex')).toBe('0');
      expect(root.getAttribute('aria-label')).toContain(root.getAttribute('data-species') === 'bee' ? 'Bee' : 'Butterfly');
      expect(root.getAttribute('class')).toContain('is-interactive');
      const hit = root.querySelector('[data-pollinator-hit]')!;
      expect(hit).toBeTruthy();
      expect(hit.tagName).toBe('circle');
      expect(hit.getAttribute('fill')).toBe('transparent');
      expect(hit.getAttribute('pointer-events')).toBe('all');
      const diameterWorld = Number(hit.getAttribute('r')) * 2;
      expect(diameterWorld).toBeCloseTo(POLLINATOR_HIT_RADIUS * 2, 5);
      // 按 360 世界单位高映射到约 820 CSS px 高的舞台换算，热区 CSS 直径远高于 48px 下限
      expect((diameterWorld * 820) / 360).toBeGreaterThanOrEqual(48);
    }
    layer.dispose();
  });

  it('fires onSelect once per pointer click or Enter/Space, stops bubbling to scene walk handler, ignores other keys', () => {
    const selected: string[] = [];
    const { parent, layer, roots } = mountLayer({
      onSelect: (sel) => selected.push(`${sel.species}:${sel.id}:${Number.isFinite(sel.x) && Number.isFinite(sel.y)}`),
    });
    let sceneWalkClicks = 0;
    parent.addEventListener('click', () => {
      sceneWalkClicks += 1;
    });

    const bee = roots.find((r) => r.getAttribute('data-species') === 'bee')!;
    const hit = bee.querySelector('[data-pollinator-hit]')!;
    fire(hit, 'click');
    expect(selected).toHaveLength(1);
    expect(selected[0]).toContain('bee:');
    expect(sceneWalkClicks, 'click stopped from reaching scene walk handler').toBe(0);

    fire(bee, 'keydown', 'Enter');
    fire(bee, 'keydown', ' ');
    expect(selected).toHaveLength(3);
    fire(bee, 'keydown', 'Tab');
    fire(bee, 'keydown', 'x');
    expect(selected).toHaveLength(3);
    expect(selected[2]).toBe(selected[0]);

    const butterfly = roots.find((r) => r.getAttribute('data-species') === 'butterfly')!;
    fire(butterfly, 'click');
    expect(selected).toHaveLength(4);
    expect(selected[3]).toContain('butterfly:');

    layer.dispose();
    fire(hit, 'click');
    expect(selected, 'disposed layer no longer emits').toHaveLength(4);
    layer.dispose(); // idempotent
  });

  it('does not emit when layer is inactive/hidden or insect is culled offscreen', () => {
    const selected: string[] = [];
    const { layer, roots } = mountLayer({ onSelect: (sel) => selected.push(sel.id), isVisible: (x) => x < 0 });
    // isVisible x<0 hides all spreadFlowers insects
    for (const r of roots) expect(r.style.display).toBe('none');
    fire(roots[0]!, 'click');
    expect(selected).toEqual([]);

    const activeLayer = mountLayer({ onSelect: (sel) => selected.push(sel.id) });
    activeLayer.layer.tick(16, { active: false, motion: true });
    fire(activeLayer.roots[0]!, 'click');
    expect(selected).toEqual([]);
    layer.dispose();
    activeLayer.layer.dispose();
  });

  it('passes tick people positions into sim startle behavior and honours motion:false', () => {
    const { layer, roots } = mountLayer();
    const root = roots[0]!;
    layer.tick(16, { active: true, motion: false, people: [] });
    const initialFlower = root.getAttribute('data-target-flower')!;
    const pos = rootPosition(root);
    // motion:false（如暂停动效）时传近处人也不推进仿真
    layer.tick(16, { active: true, motion: false, people: [pos] });
    expect(root.getAttribute('data-state')).toBe('resting');
    expect(root.getAttribute('data-target-flower')).toBe(initialFlower);

    layer.tick(16, { active: true, motion: true, people: [pos] });
    expect(root.getAttribute('data-state')).toBe('flying');
    expect(root.getAttribute('data-target-flower')).not.toBe(initialFlower);
    layer.dispose();
  });
});

describe('pollinator voice lines binding', () => {
  it('rotator picks variants whose ids map to catalog speechIds for both species', () => {
    const rotator = new SpeechVariantRotator(() => 0.4);
    for (const species of ['bee', 'butterfly'] as const) {
      const lines = POLLINATOR_LINES[species];
      expect(lines).toHaveLength(3);
      const seen = new Set<string>();
      for (let i = 0; i < 3; i++) {
        const v = rotator.nextVariant(`pollinator:${species}`, lines)!;
        expect(v).toBeTruthy();
        expect(pollinatorSpeechId(v.id)).toBe(`garden-pollinator-${v.id}`);
        seen.add(v.id);
      }
      expect(seen.size).toBe(3);
    }
  });
});
