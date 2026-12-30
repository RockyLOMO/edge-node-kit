/**
 * 统一花间传粉昆虫模拟（蝴蝶 & 蜜蜂）：纯逻辑、零 DOM / 计时器依赖。
 *
 * - 共享给小屋院子与星光小镇（及其它户外花坛场景）；
 * - 拟真节奏：慢速柔和巡航、单朵花长时间停留采蜜/休憩，安静无人打扰时不频繁换花（60 秒内仍访问多朵花）；
 * - 惊飞反应：有人（玩家 / 近处人物）进入接近半径时，停留中的昆虫飞向另一朵不同的花（优先选离人更远的花）；
 *   带惊飞冷却与新花到达前目标锁定，同一个人一直站在花旁也不会每帧疯狂切换目标；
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

/** 场景里的人物位置（玩家或 NPC 人物脚点，世界坐标） */
export interface PollinatorPersonPosition {
  readonly x: number;
  readonly y: number;
}

/** step 的可选上下文：不传时等价于无人打扰（向后兼容单参 step(dtMs)） */
export interface PollinatorStepContext {
  readonly people?: readonly PollinatorPersonPosition[];
}

/** 拟真行为参数（世界单位：小屋与小镇同为 viewH≈360 世界尺度，世界单位/秒） */
export interface PollinatorBehaviorTuning {
  readonly butterflySpeed: readonly [number, number];
  readonly beeSpeed: readonly [number, number];
  readonly minFlightDurationMs: number;
  readonly butterflyRestMs: readonly [number, number];
  readonly beeRestMs: readonly [number, number];
  /** 人靠近到这个半径内会惊飞停留中的昆虫 */
  readonly approachRadius: number;
  /** 距上次惊飞起飞至少隔这么久才允许再次被惊飞（滞回/冷却） */
  readonly startleCooldownMs: number;
  /** 惊飞选花时优先挑离惊飞者至少 approachRadius × 该倍数 的花 */
  readonly startleAvoidMultiplier: number;
}

export const POLLINATOR_BEHAVIOR: PollinatorBehaviorTuning = {
  butterflySpeed: [26, 34],
  beeSpeed: [42, 56],
  minFlightDurationMs: 1400,
  butterflyRestMs: [6000, 11000],
  beeRestMs: [4500, 8000],
  approachRadius: 88,
  startleCooldownMs: 15000,
  startleAvoidMultiplier: 1.8,
};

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
  /** 上次被人惊飞起飞时的模拟时钟（毫秒）；从未被惊飞为 -Infinity */
  lastStartleMs: number;
  wobbleAmp: number;
  wobbleFreq: number;
}

export interface PollinatorSimOptions {
  readonly flowers: readonly FlowerTarget[];
  readonly butterflies: number;
  readonly bees: number;
  readonly maxHopDistance?: number;
  readonly seed?: number;
  readonly behavior?: Partial<PollinatorBehaviorTuning>;
}

export interface PollinatorSim {
  readonly agents: PollinatorAgent[];
  readonly flowers: readonly FlowerTarget[];
  step(dtMs: number, context?: PollinatorStepContext): void;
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

function poolByHopDistance(from: { x: number; y: number }, candidates: readonly FlowerTarget[], maxHopDistance: number): readonly FlowerTarget[] {
  const nearby = candidates.filter((f) => Math.hypot(f.x - from.x, f.y - from.y) <= maxHopDistance);
  return nearby.length > 0 ? nearby : candidates;
}

function pickFromPool(pool: readonly FlowerTarget[], rng: () => number): FlowerTarget {
  return pool[Math.floor(rng() * pool.length) % pool.length]!;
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
  return pickFromPool(poolByHopDistance(current, fallbackOthers, maxHopDistance), rng);
}

/** 惊飞目的地：必须是另一朵不同的花；优先避开刚惊飞它的人、且尽量不是刚离开的那朵 */
function chooseStartleFlower(
  current: PollinatorAgent,
  flowers: readonly FlowerTarget[],
  maxHopDistance: number,
  threat: PollinatorPersonPosition,
  avoidDistance: number,
  rng: () => number,
): FlowerTarget | null {
  const different = flowers.filter((f) => f.id !== current.targetFlowerId);
  if (different.length === 0) return null;
  const fresh = different.filter((f) => f.id !== current.lastFlowerId);
  const base = fresh.length > 0 ? fresh : different;
  const safe = base.filter((f) => Math.hypot(f.x - threat.x, f.y - threat.y) >= avoidDistance);
  const pool = poolByHopDistance(current, safe.length > 0 ? safe : base, maxHopDistance);
  return pool.length > 0 ? pickFromPool(pool, rng) : null;
}

function nearestPersonWithin(
  agent: PollinatorAgent,
  people: readonly PollinatorPersonPosition[] | undefined,
  radius: number,
): PollinatorPersonPosition | null {
  if (!people?.length) return null;
  const rSq = radius * radius;
  let best: PollinatorPersonPosition | null = null;
  let bestSq = rSq;
  for (const p of people) {
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const dx = p.x - agent.x;
    const dy = p.y - agent.y;
    const dSq = dx * dx + dy * dy;
    if (dSq <= bestSq) {
      bestSq = dSq;
      best = p;
    }
  }
  return best;
}

function restDurationMs(species: PollinatorSpecies, rng: () => number, behavior: PollinatorBehaviorTuning): number {
  const [min, max] = species === 'butterfly' ? behavior.butterflyRestMs : behavior.beeRestMs;
  return min + rng() * (max - min);
}

function launchFlight(agent: PollinatorAgent, dest: FlowerTarget, rng: () => number, behavior: PollinatorBehaviorTuning): void {
  const land = pickLandingPoint(dest, rng);
  const dist = Math.hypot(land.x - agent.x, land.y - agent.y);
  const [speedMin, speedMax] = agent.species === 'butterfly' ? behavior.butterflySpeed : behavior.beeSpeed;
  const speed = speedMin + rng() * (speedMax - speedMin);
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
  agent.flightDurationMs = Math.max(behavior.minFlightDurationMs, (dist / speed) * 1000);
  agent.wobbleAmp = agent.species === 'butterfly' ? 4.5 + rng() * 2.5 : 2.5 + rng() * 2;
  agent.wobbleFreq = agent.species === 'butterfly' ? 1.8 + rng() * 1.2 : 3 + rng() * 1.2;
  if (Math.abs(land.x - agent.x) > 1) agent.heading = land.x >= agent.x ? 1 : -1;
  agent.state = 'flying';
}

/** 按当前 flightElapsedMs / flightDurationMs 求弧线+起伏上的位置（生成初始中途飞行与逐帧推进共用同一公式） */
function sampleFlightPoint(agent: PollinatorAgent): { x: number; y: number } {
  const u = Math.max(0, Math.min(1, agent.flightElapsedMs / agent.flightDurationMs));
  // 缓入缓出：起飞舒缓、途中轻盈、落花轻收
  const t = u < 0.5 ? 2 * u * u : 1 - (-2 * u + 2) ** 2 / 2;
  const inv = 1 - t;
  const baseX = inv * inv * agent.startX + 2 * inv * t * agent.ctrlX + t * t * agent.targetX;
  const baseY = inv * inv * agent.startY + 2 * inv * t * agent.ctrlY + t * t * agent.targetY;
  const flutterY = Math.sin(u * Math.PI * agent.wobbleFreq) * agent.wobbleAmp * Math.sin(u * Math.PI);
  return { x: baseX, y: baseY + flutterY };
}

function stepFlying(agent: PollinatorAgent, dtMs: number, dtSec: number, behavior: PollinatorBehaviorTuning, rng: () => number): void {
  agent.wingPhase += dtSec * (agent.species === 'butterfly' ? 16 : 42);
  agent.flightElapsedMs += dtMs;
  const u = Math.max(0, Math.min(1, agent.flightElapsedMs / agent.flightDurationMs));
  const next = sampleFlightPoint(agent);
  if (Math.abs(next.x - agent.x) > 0.02) agent.heading = next.x >= agent.x ? 1 : -1;
  agent.x = next.x;
  agent.y = next.y;
  if (u >= 1) {
    agent.x = agent.targetX;
    agent.y = agent.targetY;
    agent.state = 'resting';
    agent.restRemainingMs = restDurationMs(agent.species, rng, behavior);
  }
}

/** 创建可跨场景复用的蝴蝶/蜜蜂花间飞舞模拟器 */
export function createPollinatorSim(opts: PollinatorSimOptions): PollinatorSim {
  const rng = createRng(opts.seed ?? 20261227);
  const behavior: PollinatorBehaviorTuning = { ...POLLINATOR_BEHAVIOR, ...opts.behavior };
  const maxHopDistance = Math.max(80, opts.maxHopDistance ?? 480);
  let flowers: readonly FlowerTarget[] = [...opts.flowers];
  let elapsedMs = 0;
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
      restRemainingMs: restDurationMs(species, rng, behavior) * (0.35 + rng() * 0.65),
      lastStartleMs: Number.NEGATIVE_INFINITY,
      wobbleAmp: species === 'butterfly' ? 5 : 3,
      wobbleFreq: species === 'butterfly' ? 2.4 : 3.6,
    };
    if (index % 2 === 1 && flowers.length > 1) {
      launchFlight(agent, chooseNextFlower(agent, flowers, maxHopDistance, rng), rng, behavior);
      agent.flightElapsedMs = agent.flightDurationMs * rng() * 0.6;
      const initialPos = sampleFlightPoint(agent);
      agent.x = initialPos.x;
      agent.y = initialPos.y;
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
    step(rawDtMs: number, context?: PollinatorStepContext): void {
      if (flowers.length === 0 || !Number.isFinite(rawDtMs) || rawDtMs <= 0) return;
      const dtMs = Math.min(250, rawDtMs);
      const dtSec = dtMs / 1000;
      elapsedMs += dtMs;
      for (const agent of agents) {
        if (agent.state === 'resting') {
          agent.wingPhase += dtSec * (agent.species === 'butterfly' ? 2.4 : 18);
          agent.restRemainingMs -= dtMs;
          const threat =
            flowers.length > 1 && elapsedMs - agent.lastStartleMs >= behavior.startleCooldownMs
              ? nearestPersonWithin(agent, context?.people, behavior.approachRadius)
              : null;
          const startleDest = threat
            ? chooseStartleFlower(agent, flowers, maxHopDistance, threat, behavior.approachRadius * behavior.startleAvoidMultiplier, rng)
            : null;
          if (startleDest) {
            agent.lastStartleMs = elapsedMs;
            launchFlight(agent, startleDest, rng, behavior);
          } else if (agent.restRemainingMs <= 0) {
            launchFlight(agent, chooseNextFlower(agent, flowers, maxHopDistance, rng), rng, behavior);
          }
        }
        if (agent.state === 'flying') stepFlying(agent, dtMs, dtSec, behavior, rng);
      }
    },
  };
}
