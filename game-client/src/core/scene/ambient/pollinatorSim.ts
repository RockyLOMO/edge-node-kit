/**
 * 统一花间传粉昆虫模拟（蝴蝶 & 蜜蜂）：纯逻辑、零 DOM / 计时器依赖。
 *
 * - 共享给小屋院子与星光小镇（及其它户外花坛场景）；
 * - 每只蝴蝶 / 蜜蜂都会真实地「随机寻找另一处花坛 → 弧线飞近并轻盈起伏 → 落在花上停顿采蜜 → 再飞向下一朵不同的花」；
 * - 使用确定性伪随机种子，方便单测断言与复现，不另开 requestAnimationFrame。
 */
export type PollinatorSpecies = 'butterfly' | 'bee';
export type PollinatorState = 'flying' | 'resting';

export interface FlowerTarget {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly rx: number;
  readonly ry: number;
}

export interface PollinatorAgent {
  readonly id: string;
  readonly species: PollinatorSpecies;
  readonly paletteIndex: number;
  x: number;
  y: number;
  heading: 1 | -1;
  wingPhase: number;
  state: PollinatorState;
  targetFlowerId: string;
  lastFlowerId: string | null;
  startX: number;
  startY: number;
  ctrlX: number;
  ctrlY: number;
  targetX: number;
  targetY: number;
  flightElapsedMs: number;
  flightDurationMs: number;
  restRemainingMs: number;
  wobbleAmp: number;
  wobbleFreq: number;
}

export interface PollinatorSimOptions {
  readonly flowers: readonly FlowerTarget[];
  readonly butterflies: number;
  readonly bees: number;
  readonly maxHopDistance?: number;
  readonly seed?: number;
}

export interface PollinatorSim {
  readonly agents: PollinatorAgent[];
  readonly flowers: readonly FlowerTarget[];
  step(dtMs: number): void;
  setFlowers(next: readonly FlowerTarget[]): void;
}

function createRng(seed: number): () => number {
  let a = (seed | 0) || 1337;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickLandingPoint(flower: FlowerTarget, rng: () => number): { x: number; y: number } {
  const rx = Math.max(2, flower.rx * 0.72);
  const ry = Math.max(2, flower.ry * 0.62);
  return {
    x: flower.x + (rng() * 2 - 1) * rx,
    y: flower.y + (rng() * 2 - 1) * ry - 2,
  };
}

function chooseNextFlower(
  current: PollinatorAgent,
  flowers: readonly FlowerTarget[],
  maxHopDistance: number,
  rng: () => number,
): FlowerTarget {
  if (flowers.length <= 1) return flowers[0]!;
  const others = flowers.filter((f) => f.id !== current.targetFlowerId && f.id !== current.lastFlowerId);
  const fallbackOthers = others.length > 0 ? others : flowers.filter((f) => f.id !== current.targetFlowerId);
  const nearby = fallbackOthers.filter((f) => Math.hypot(f.x - current.x, f.y - current.y) <= maxHopDistance);
  const pool = nearby.length > 0 ? nearby : fallbackOthers;
  return pool[Math.floor(rng() * pool.length) % pool.length]!;
}

function restDurationMs(species: PollinatorSpecies, rng: () => number): number {
  return species === 'butterfly' ? 1600 + rng() * 2600 : 900 + rng() * 1500;
}

function launchFlight(agent: PollinatorAgent, dest: FlowerTarget, rng: () => number): void {
  const land = pickLandingPoint(dest, rng);
  const dist = Math.hypot(land.x - agent.x, land.y - agent.y);
  const speed = agent.species === 'butterfly' ? 42 + rng() * 18 : 74 + rng() * 26;
  const arcLift = agent.species === 'butterfly' ? 22 + Math.min(34, dist * 0.14) : 14 + Math.min(24, dist * 0.1);
  agent.lastFlowerId = agent.targetFlowerId;
  agent.targetFlowerId = dest.id;
  agent.startX = agent.x;
  agent.startY = agent.y;
  agent.targetX = land.x;
  agent.targetY = land.y;
  agent.ctrlX = (agent.x + land.x) * 0.5 + (rng() * 2 - 1) * Math.min(48, dist * 0.22);
  agent.ctrlY = Math.min(agent.y, land.y) - arcLift;
  agent.flightElapsedMs = 0;
  agent.flightDurationMs = Math.max(850, (dist / speed) * 1000);
  agent.wobbleAmp = agent.species === 'butterfly' ? 5.5 + rng() * 3.5 : 3 + rng() * 2.5;
  agent.wobbleFreq = agent.species === 'butterfly' ? 2.4 + rng() * 1.4 : 4.2 + rng() * 1.6;
  if (Math.abs(land.x - agent.x) > 1) agent.heading = land.x >= agent.x ? 1 : -1;
  agent.state = 'flying';
}

/** 创建可跨场景复用的蝴蝶/蜜蜂花间飞舞模拟器 */
export function createPollinatorSim(opts: PollinatorSimOptions): PollinatorSim {
  const rng = createRng(opts.seed ?? 20261227);
  const maxHopDistance = Math.max(80, opts.maxHopDistance ?? 480);
  let flowers: readonly FlowerTarget[] = [...opts.flowers];
  const agents: PollinatorAgent[] = [];

  const spawn = (species: PollinatorSpecies, index: number): void => {
    if (flowers.length === 0) return;
    const startFlower = flowers[Math.floor(rng() * flowers.length) % flowers.length]!;
    const pt = pickLandingPoint(startFlower, rng);
    const agent: PollinatorAgent = {
      id: `${species}_${index}`,
      species,
      paletteIndex: index,
      x: pt.x,
      y: pt.y,
      heading: rng() < 0.5 ? 1 : -1,
      wingPhase: rng() * Math.PI * 2,
      state: 'resting',
      targetFlowerId: startFlower.id,
      lastFlowerId: null,
      startX: pt.x,
      startY: pt.y,
      ctrlX: pt.x,
      ctrlY: pt.y - 16,
      targetX: pt.x,
      targetY: pt.y,
      flightElapsedMs: 0,
      flightDurationMs: 1200,
      restRemainingMs: restDurationMs(species, rng) * (0.25 + rng() * 0.85),
      wobbleAmp: species === 'butterfly' ? 6 : 3.5,
      wobbleFreq: species === 'butterfly' ? 3 : 4.8,
    };
    if (index % 2 === 1 && flowers.length > 1) {
      launchFlight(agent, chooseNextFlower(agent, flowers, maxHopDistance, rng), rng);
      agent.flightElapsedMs = agent.flightDurationMs * rng() * 0.6;
    }
    agents.push(agent);
  };

  for (let i = 0; i < Math.max(0, Math.trunc(opts.butterflies)); i++) spawn('butterfly', i);
  for (let i = 0; i < Math.max(0, Math.trunc(opts.bees)); i++) spawn('bee', i);

  return {
    agents,
    get flowers() {
      return flowers;
    },
    setFlowers(next: readonly FlowerTarget[]): void {
      flowers = [...next];
    },
    step(rawDtMs: number): void {
      if (flowers.length === 0 || !Number.isFinite(rawDtMs) || rawDtMs <= 0) return;
      const dtMs = Math.min(250, rawDtMs);
      const dtSec = dtMs / 1000;
      for (const agent of agents) {
        if (agent.state === 'resting') {
          agent.wingPhase += dtSec * (agent.species === 'butterfly' ? 2.4 : 18);
          agent.restRemainingMs -= dtMs;
          if (agent.restRemainingMs <= 0) {
            const nextFlower = chooseNextFlower(agent, flowers, maxHopDistance, rng);
            launchFlight(agent, nextFlower, rng);
          }
          continue;
        }
        agent.wingPhase += dtSec * (agent.species === 'butterfly' ? 16 : 42);
        agent.flightElapsedMs += dtMs;
        const u = Math.max(0, Math.min(1, agent.flightElapsedMs / agent.flightDurationMs));
        // 缓入缓出：起飞舒缓、途中轻盈、落花轻收
        const t = u < 0.5 ? 2 * u * u : 1 - (-2 * u + 2) ** 2 / 2;
        const inv = 1 - t;
        const baseX = inv * inv * agent.startX + 2 * inv * t * agent.ctrlX + t * t * agent.targetX;
        const baseY = inv * inv * agent.startY + 2 * inv * t * agent.ctrlY + t * t * agent.targetY;
        const envelope = Math.sin(u * Math.PI);
        const flutterY = Math.sin(u * Math.PI * agent.wobbleFreq) * agent.wobbleAmp * envelope;
        const nextX = baseX;
        const nextY = baseY + flutterY;
        if (Math.abs(nextX - agent.x) > 0.02) agent.heading = nextX >= agent.x ? 1 : -1;
        agent.x = nextX;
        agent.y = nextY;
        if (u >= 1) {
          agent.x = agent.targetX;
          agent.y = agent.targetY;
          agent.state = 'resting';
          agent.restRemainingMs = restDurationMs(agent.species, rng);
        }
      }
    },
  };
}
